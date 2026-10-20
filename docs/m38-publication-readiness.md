# M38: Gmail contact retention and final publication readiness (local only)

**Start gate:** M37 committed (`6d63b5f`), tree clean.

**Boundaries:**
- No Gmail OAuth, project, trigger or mailbox changes.
- No Cloudflare/DNS changes, deploys, remote operations, dependencies, secrets, staging or commits.
- No personal name, address or state/location in any new repo text.

**Disclaimer:** this is not legal sign-off, and a QA PASS is not permission to publish.

## Plan
1. **T1, Gmail retention (platform-developer).** `tools/gmail-retention/`, standalone Google Apps Script:
   - pure retention logic (calendar-month cutoff, eligibility, legal hold, ambiguity checks);
   - a thin GmailApp adapter;
   - `DRY_RUN=true` by default;
   - Node built-in tests (`node --test`, no dependencies);
   - `docs/m38-gmail-retention.md`.
2. **T2, web (frontend-developer).**
   - Privacy wording for the inactive and activated states. It describes the activated state only as what WILL happen
     once configured and tested.
   - Small M37 QA leftovers: the "Last updated" date next to the effective-date text (D6), the test name that
     overclaims (D8), and widening the identity guard to titles, meta and all articles.
3. **Overseer.**
   - This document: Privacy wording, blockers, the ten-article sign-off, the B6 handoff and GO/NO-GO.
   - Minimal corrections to the M37 docs: D4 SB 757/HB 462 threshold overstatement, D5 audit line numbers.
4. **QA.** One Opus review.

## Facts verified for the Gmail design (2026-10-20, official Google pages)
- **Trash:** https://support.google.com/mail/answer/7401 says "Up to 30 days after deletion … You can recover the message
  from your trash", then "After 30 days: The message is permanently deleted." Backups are not mentioned, so nothing is
  promised about them.
- **Quotas:** https://developers.google.com/apps-script/guides/services/quotas, consumer accounts:
  - "Script runtime: 6 min / execution".
  - "Triggers total runtime: 90 min / day".
  - "Email read/write (excluding send): 20,000 / day".
  - "If you exceed a quota or limitation, your script throws an exception and execution stops."
- **Thread semantics:** https://developers.google.com/apps-script/reference/gmail/gmail-thread:
  - `getLastMessageDate()`: "Gets the date of this thread's most recent message."
  - `getLabels()`: "Returns the user-created labels on this thread."
  - `addLabel`: "Adds this label to the thread."
  - "The ID of a thread varies based on the messages it contains."
- **Batch limits:** https://developers.google.com/apps-script/reference/gmail/gmail-app gives no stated limit for
  `search` max or `moveThreadsToTrash`. The script therefore uses conservative batches (UNVERIFIED limit).

## Open M37 QA items carried into M38
- **D4:** the SB 757/HB 462 threshold overstatement. Fixed in the docs (Overseer).
- **D5:** B6 audit line numbers. Fixed (Overseer).
- **D6:** the "Last updated" date next to the effective-date text (T2).
- **D7:** the contact form is the only rights channel, so activation is a launch condition (see GO/NO-GO).
- **D8:** the test name overclaims (T2).
- **Redaction QA item 3:** the hash-to-word check was BLOCKED. The owner may run the one-line node check given in M37;
  the T2 guard expansion is re-checked by M38 QA.

## Legal and owner status (C1-C8; drafts from M37, unchanged unless noted)
| Item | Status | Blocks publication? |
|---|---|---|
| C1: privacy controller and rights | Brand-only operator wording ("an individual operating under the ValueScope name"); rights requests go through the contact form. `[LEGAL REVIEW]` kept (N1, N3, N5: whether a brand-only controller statement suffices). | Yes, until counsel reviews it or the owner accepts the risk. |
| C2: contact retention | Wording updated in M38 for the inactive and activated states (Gmail, monthly clean-up, Trash up to 30 days, backups outside our control, legal hold). `[LEGAL REVIEW]` kept. | Yes (counsel). |
| C3: future search retention | Conditional; nothing is stored in this release. Owner and Legal markers kept. | No (future only). |
| C4-C6: not advice, accuracy, trademarks | Drafted. `[LEGAL REVIEW]` kept (N5, N7). | Yes (counsel). |
| C7: liability and governing law | NOT drafted. Needs counsel (N5). No state is selected; NC is not assumed. | Yes. |
| C8: affiliate | Says no current participation. The future disclosure goes next to links (16 CFR 255.5). The Amazon template is inactive. | No while there are no links. |

**Jurisdiction** (unchanged from M37):
- NC § 75-64 (disposal) likely applies once the contact form is live. The monthly Gmail clean-up plus Trash expiry is the
  disposal procedure.
- NC § 75-65 and the other state breach statute in the register (L15) likely do not cover name + email.
- VCDPA: below its thresholds.
- SB 1022: not law.
- CalOPPA: the prudent baseline.
- FTC § 5: the truthfulness benchmark.
- The details are in `docs/m37-legal-sources.md` (N1-N9 open).

## Ten-article sign-off checklist (owner reads and ticks; draft banners stay until done)
The corrections from `docs/m37-editorial-verification.md` §4 were applied in M37. The owner still decides:

| # | Article (`web/src/learn/articles/`) | What to read and confirm |
|---|---|---|
| 1 | nutrition-facts-label.ts | The simplified-format footnote is not required (101.9(f)(5); NF11). The %DV example is labelled "simplified". "Usually in milligrams" (NF6). |
| 2 | supplement-facts-label.ts | Amounts are per serving (101.36, verified). "Less than 1%" applies to ingredients with a DRV (SF6). Proprietary blend wording (SF8). The ingredient statement (A2.4). |
| 3 | serving-sizes.ts | RACC left unexpanded (or expand, per SS2). "Varied" applies to random-weight products (SS6). Servings in the net-quantity statement (SS7). SS8 rests on FDA guide wording only. |
| 4 | package-quantity.ts | Net quantity is 21 CFR 101.7 (not 101.105). PQ4 rests on the guide only. PQ5/PQ7 as corrected. Unit-price arithmetic only. |
| 5 | missing-data.ts | "Not a significant source" (MD6, A6.7). Missing is not zero. |
| 6 | nutrients-per-calorie.ts | Rounding note only; no calorie-method claim. |
| 7 | nutrient-ratios.ts | Omega-3 wording rests on NCCIH only (ODS blocked). mg/g conversion example (650 ÷ 2,000 = 0.325). |
| 8 | supplement-forms.ts | The several-units-per-serving tip is conditional. |
| 9 | vitamin-mineral-units.ts | Units rule (VM2). No IU conversion stated (unverifiable). |
| 10 | how-valuescope-reads-labels.ts | Simplified format depends on insignificant nutrients, not package size (HV1). Pipeline description accurate (label-first, OCR unverified, missing ≠ zero, database-only never ranks). |

Also:
- **Source policy:** add eCFR URLs for 101.7, 101.9 and 101.36 to `web/src/learn/sources.ts`, or keep FDA-page
  attribution.
- **Dates:** re-read the dated copy before launch.

## Future full-mode prerequisites (B6 handoff; NOT done, backend not modified)
From `docs/m37-b6-retention-audit.md`, before ANY production search processing:
1. **Actual pruning:** apply retention (`PRUNE_APPLY`) or replace it. Today it is a dry run only, so data would be kept
   indefinitely.
2. **Visitor-query retention:** set periods for `searches`, `recent_queries` and the `fail:<searchKey>` counters. Drop
   the "newest 200 kept regardless of age" rule for visitor text.
3. **Mandatory salted hashing (B5):** make full mode refuse to write IP-derived counters without `IP_HASH_SALT`. Today it
   falls back to unsalted SHA-256 with an alert.
4. **Erasure support:** add a path to delete a visitor's stored query or messages on request. There is none today.
5. **Update Privacy, then re-assess** VCDPA "reasonably linkable" data (N9), before enabling.

## Privacy wording (applied in web/src/pages/ContentPages.tsx; not legal sign-off)
- **Now (inactive):** "Until then, the form is switched off and nothing is sent."
- **Once switched on** (conditional wording; `[LEGAL REVIEW]` kept): "When the contact form is switched on, your message
  will be delivered by Cloudflare's email service to the operator's Gmail mailbox. The ValueScope website will store no
  message bodies. A monthly clean-up will move conversations whose latest message is at least three calendar months old
  to the mailbox's Trash, so a conversation can stay in the active mailbox for up to about four months. Gmail permanently
  deletes Trash after up to 30 days. Copies in Google's own backup systems are governed by Google's policies, and
  ValueScope does not control them. Messages under a legal hold will be kept as long as legally necessary. Please do not
  include health or other sensitive information in your message."
- **Categories paragraph:** adds that, once the form is switched on, the message is also held by Gmail under Google's
  policies.
- **Unchanged:** the approved Cloudflare B3 sentence and link.
- **Draft banners:** they now read "Draft last revised <date>" (D6), so they cannot be mistaken for an effective date.

## Publication GO/NO-GO
- **Technical: ready.**
  - Website-first site, contact form fail-closed, no storage.
  - The Gmail clean-up script is built and tested locally, with DRY_RUN on and NOT activated.
- **Publication: NO-GO** until all of these are done:
  1. Counsel reviews the `[LEGAL REVIEW]` clauses and drafts C7 liability and governing law (N1-N9). Alternatively, the
     owner knowingly publishes the drafts with visible markers.
  2. The owner signs off the ten articles above and removes the draft banners.
  3. **Contact activation, which is the only rights channel (D7):**
     - Cloudflare Email Service (`docs/m36-owner-actions.md`).
     - Gmail labels and filter, then the retention script: dry-run inspection, a manual run, then the monthly trigger
       (`docs/m38-gmail-retention.md`).
     - A test message, verified end to end.
  4. Set `PUBLICATION_DATE` in `web/src/site/publication.ts`, then rebuild and redeploy.
  5. Attach the domain and the `www` redirect (M35 plan §G), then run the smoke tests (§I).
- **Optional:** the owner runs the one-line hash check from M37 to confirm that the guard hashes match the private
  words.
