# M34 Verified Source Fact Sheet

> **Erratum (M38, 2026-10-20; source: docs/m37-editorial-verification.md §3-§4):**
> - "21 CFR 101.105" (A8.3, A9.x) should read **21 CFR 101.7**. The current Title 21 eCFR structure has no §101.105.
> - A2.3 and A2.6 are paraphrases, not verbatim. The real text is in m37-editorial-verification §3.
> - A1.6 is superseded by 21 CFR 101.9(f)(5): the simplified format does not require the footnote.
> - A6.7 should say the statement is "required when the line is omitted".
> - A8.2 is now verified (21 CFR 101.36).
> - The original entries below are kept unchanged for the record.

**Purpose.** The only factual basis for the M34 educational articles and the launch checklist. Writers must not add facts that are not here.
**Access date for every entry:** 2026-10-20.
**Verification statement.** Each "Verified" claim was checked against the quote shown beside it, retrieved from the cited page on the access date. Quotes were read from page text returned by the fetch tool (WebFetch pages are converted and summarised by a small model, so wording of those quotes is as returned; re-check wording before using any quote verbatim in published text). The FDA Food Labeling Guide quotes were read directly from the downloaded PDF text. Anything not checked this way is under "UNVERIFIED" in its section. No USDA, Open Food Facts or Amazon API endpoint was called.

**Blocked sources (read this first).**
- eCFR (ecfr.gov, all of 21 CFR 101.9, 101.12, 101.36, 101.105) redirected to an unblock page (HTTP 302) on every attempt, so no CFR text was read directly. Regulatory facts below are cited to the FDA Food Labeling Guide and FDA pages, which cite the CFR paragraphs. Their CFR paragraph numbers are quoted from those pages, not from eCFR.
- ods.od.nih.gov returned HTTP 403 for every fact sheet. All ODS claims are UNVERIFIED.
- Several FDA URLs returned 404 (dietary supplement Chapter II/III, "changes to the Nutrition Facts label", Q&A compliance page).

Source key:
- FLG = FDA, A Food Labeling Guide (guidance, nonbinding). https://www.fda.gov/files/food/published/Food-Labeling-Guide-(PDF).pdf . Note: it is a guidance document and parts are older than the current rule; the calorie rounding answer N8 below is from the guide.
- FDA-HOW = https://www.fda.gov/food/nutrition-facts-label/how-understand-and-use-nutrition-facts-label
- FDA-CAL = https://www.fda.gov/food/nutrition-facts-label/calories-nutrition-facts-label
- FDA-SERV = https://www.fda.gov/food/nutrition-facts-label/serving-size-nutrition-facts-label
- FDA-DV = https://www.fda.gov/food/nutrition-facts-label/daily-value-nutrition-and-supplement-facts-labels
- FDA-SUP = https://www.fda.gov/food/dietary-supplements-guidance-documents-regulatory-information/dietary-supplement-labeling-guide-chapter-iv-nutrition-labeling

---

## A. Article facts

### A1. Reading Nutrition Facts labels
- **A1.1** Check servings per container and serving size first. FDA-HOW. "the number of servings in the package (servings per container) and the serving size."
- **A1.2** Calories are an energy measure per serving. FDA-HOW. "Calories provide a measure of how much energy you get from a serving of this food."
- **A1.3** %DV is the percentage of the Daily Value in one serving. FDA-HOW. "The % Daily Value (%DV) is the percentage of the Daily Value for each nutrient in a serving of the food."
- **A1.4** FDA's 5/20 guide. FDA-HOW. "5% DV or less of a nutrient per serving is considered low." and "20% DV or more of a nutrient per serving is considered high."
- **A1.5** 2,000 calories is a general guide. FDA-HOW. "2,000 calories a day is used as a general guide for nutrition advice."
- **A1.6** Small packages: the %DV basis statement. FLG L-section (21 CFR 101.9(f)). "The simplified format only requires the statement "Percent Daily Values are based on a 2,000 calorie diet" regardless of the size of the package."
- **A1.7** Protein DV is 50 g. FLG N21 (also FDA-DV). "The DRV for protein for adults and children 4 or more years of age is 50 grams."

### A2. Reading Supplement Facts labels
- **A2.1** The panel follows 21 CFR 101.36 format rules. FDA-SUP. "must be enclosed in a box by using hairlines" (21 CFR 101.36(e)).
- **A2.2** Dietary ingredients with no Daily Value are flagged. FDA-SUP. Marked with a symbol referring to the footnote "Daily Value Not Established" (21 CFR 101.36(b)(2)(iii)(F), (b)(3)).
- **A2.3** Blends are named as blends. FDA-SUP. Blends "must be identified as "Proprietary Blend" or an appropriately descriptive term or fanciful name" (as returned by the fetch tool; paraphrase risk, re-check).
- **A2.4** Binders, excipients and fillers are not dietary ingredients and go in the ingredient statement. FDA-SUP. They "must be included in the ingredient statement."
- **A2.5** Amounts rounding to 0% DV are shown as "Less than 1%". FDA-SUP. "Less than 1%" or "< 1%".
- **A2.6** Vitamin and mineral units follow 101.9(c)(8)(iv). FDA-SUP. "Units must match those in 21 CFR 101.9(c)(8)(iv)"; the page's example: vitamin C in milligrams.

### A3. Serving sizes and servings per container
- **A3.1** Serving sizes reflect typical consumption. FDA-SERV. "serving sizes must be based on the amount of food people typically consume."
- **A3.2** Household measure plus metric. FDA-SERV. "The serving size is shown as a common household measure that is appropriate to the food." Metric grams follow. FLG: "expressed as a common household measure followed by the equivalent metric quantity in parenthesis (e.g., "1/2 cup (112 g)")."
- **A3.3** The RACC drives the serving size (21 CFR 101.9(b)(2)-(4)). FLG. "Determine the serving size for your multi-serving product using the RACC for the product."
- **A3.4** Dual-column labels show per-serving and whole-package amounts. FDA-SERV. "Packages with "dual-column" labels let you know how many calories and nutrients" you consume if you eat or drink the whole package at once.
- **A3.5** Second column does not repeat serving info. FLG L24. "The dual listing of serving size and servings per container is not required when providing a second column of nutrient information."
- **A3.6** Single-serving containers may omit servings per container. FLG L83. "Single serving containers may omit the "servings per container" declaration."
- **A3.7** Servings per container may be "varied" for some packages. FLG (21 CFR 101.9(d)(13)(ii)). "Listing the servings per container as "varied"" (fragment; context is packages with variable contents).
- **A3.8** With no recommended amount, a supplement serving is one unit. FDA-SUP. "1 unit (e.g., tablet, capsule, packet, teaspoonful, etc)."

### A4. Nutrients per calorie
- **A4.1** Calories are the per-serving energy figure. FDA-CAL. Calories are "the total number of calories, or "energy" you get from all sources."
- **A4.2** Calories scale with servings. FDA-CAL. "if you eat two servings you would be getting two times the calories shown on the label."
- **A4.3** Fat, carbohydrate, protein furnish 9, 4 and 4 calories per gram; the footnote is optional on the label. FLG L12 (21 CFR 101.9(d)(10)). "fat, carbohydrate, and protein furnish 9, 4, and 4 calories per gram, respectively?" Answer: "No, the use of that footnote is optional."
- **A4.4** Calorie rounding on labels. FLG N8 (21 CFR 101.9(c)(1)). "50 calories or less--Round to nearest 5-calorie increment" and "Above 50 calories--Round to nearest 10-calorie increment". So a label calorie value is rounded and cannot be used to derive exact grams.
- **A4.5** Calorie-free threshold. FLG N7. "may be expressed as zero or to the nearest 5 calorie increment... Foods with less than 5 calories meet the definition of "calorie free""
- **A4.6** Alcohol also supplies calories (Atwater factors, 7.07 per gram for alcohol per USDA Handbook 74). FLG N9. "USDA Handbook No. 74 provides a specific food factor of 7.07 calories per gram of alcohol."
- Caveat for writers: FDA-CAL does NOT state the 4/4/9 figures; use A4.3 and say the figures are general factors, not label-declared values. See UNVERIFIED for the CFR methods.

### A5. Nutrient-to-nutrient ratios; omega-3 EPA/DHA
- **A5.1** Label gives protein per serving in grams, which is the numerator for protein ratios. See A1.7, A6.3. A "ratio" computed by ValueScope is derived, not a label value (internal method; no external source).
- **A5.2** DV reference points exist for some nutrients, e.g. protein 50 g, vitamin D 20 mcg, calcium 1,300 mg, iron 18 mg, potassium 4,700 mg. FDA-DV. Selected values as returned: protein 50 g, vitamin D 20 mcg, calcium 1,300 mg, iron 18 mg, potassium 4,700 mg.
- **A5.3** Supplement dietary ingredients without a DV cannot be shown as %DV. See A2.2.
- All ODS omega-3 (EPA, DHA, ALA) statements are UNVERIFIED (ODS blocked). See "UNVERIFIED".

### A6. Missing data is not zero (rounding rules)
- **A6.1** Fat under 0.5 g is declared 0 g. FLG N12 (21 CFR 101.9(c)(1)(i), (c)(2)). "Because it is present at a level below 0.5 g, the level of fat is expressed as 0 g."
- **A6.2** Calories under 5 may be declared zero. FLG N7. See A4.5.
- **A6.3** Protein is rounded to the nearest whole gram or "less than 1 gram". FLG (21 CFR 101.9(c)(7), (d)(7)(i)). "Protein can be expressed to the nearest whole gram (i.e., 1 g); or the label can state "less than 1 gram""
- **A6.4** Fibre under 1 g. FLG. "fiber is to be expressed as "Less than 1 gram" or "Contains less than 1 gram,"" or may be omitted with the statement "Not a significant source of dietary fiber."
- **A6.5** A declared zero gives a zero %DV. FLG. "whenever a declared quantitative amount is zero, the declared percent Daily Value will also be zero."
- **A6.6** Percent Daily Values may be computed from unrounded amounts. FLG N14 (21 CFR 101.9(d)(7)(ii)). "calculated by dividing either the amount declared on the label for each nutrient or the actual amount of each nutrient (i.e., before rounding)" by the DRV.
- **A6.7** Nutrients may be left off in some cases. FLG (fibre). Optional statement "Not a significant source of..." is allowed. Absence of a line therefore does not by itself prove zero.
- **A6.8** Supplement nutrients present under 2% of the RDI may be omitted. FDA-SUP. Dietary ingredients with RDIs "may not be listed when present at less than 2 percent of the RDI." (As returned by fetch tool; re-check wording.)

### A7. Vitamins and minerals: units
- **A7.1** Vitamin D is listed in mcg; DV 20 mcg. FDA-DV. "Vitamin D ... 20mcg."
- **A7.2** Folate in mcg DFE; DV 400 mcg DFE. FDA-DV. "mcg DFE = micrograms of dietary folate equivalents."
- **A7.3** Vitamin A in mcg RAE; DV 900 mcg RAE. FDA-DV. "mcg RAE = micrograms of retinol activity equivalents."
- **A7.4** Other units in the key: mg, mcg, mg NE, IU. FDA-DV. "mcg = micrograms"; "mg NE = milligrams of niacin equivalents"; "IU = international units".
- **A7.5** Supplement units follow the vitamin/mineral rules. See A2.6.
- The 1 mcg = 40 IU vitamin D conversion and "IU on older labels" are UNVERIFIED (ODS blocked; FDA-DV does not describe IU changes).

### A8. Powders, capsules, tablets, softgels
- **A8.1** Serving unit for supplements is the discrete unit when no recommended amount. See A3.8 (tablet, capsule, packet, teaspoonful).
- **A8.2** Amounts on a supplement panel are per serving, and a serving may be more than one unit. This is NOT directly quoted by any fetched source; UNVERIFIED as a regulatory statement (A3.8 only covers the default of 1 unit).
- **A8.3** Net contents: solids by weight, liquids by fluid measure, or numeric count. FLG ch.5 Q1 (21 CFR 101.105(a)(b)(c)). "It must be expressed in weight, measure or numeric count."
- **A8.4** Binders and fillers are not counted as dietary ingredients. See A2.4.

### A9. Package quantity and price comparison
- **A9.1** Definition. FLG ch.5 Q1 (21 CFR 101.105). "The net quantity of contents (net quantity statement) is the statement on the label which provides the amount of food in the container or package."
- **A9.2** Weight vs fluid measure. FLG ch.5 Q1. "if the food is solid, semisolid or viscous, it should be expressed in terms of weight. If the food is a liquid it should be expressed in fluid measure (e.g., fl oz)."
- **A9.3** Placement. FLG ch.5 Q2 (21 CFR 101.105(e),(f)). "placed as a distinct item in the bottom 30 percent of the principal display panel"
- **A9.4** Metric and U.S. units. FLG ch.5 Q3. "must show the net contents in both metric (grams, kilograms, milliliters, liters) and U.S. Customary System (ounces, pounds, fluid ounces) terms."
- **A9.5** The net quantity is distinct from the serving count: servings per container (A3) and net quantity (A9.1) are separate declarations. Single-serving containers: net quantity must agree with any metric serving. FLG L83: if voluntarily included "it must be consistent with the net quantity of contents value."
- Unit pricing in general terms: UNVERIFIED (no primary source found).
- Amazon price display rules are in section B.

### A10. Label extraction and OCR uncertainty
- Sources are internal. No external fact is claimed. Writers may describe only ValueScope's own method (label-first extraction, fail-closed on OCR failure, label eligibility gate) as documented in the repo (`docs/`), and must not cite FDA/ODS for OCR behaviour.
- Supporting regulatory facts writers may pair with it: label formats vary (A1.6, A3.4, A3.6, A6.7), and rounding means a label value is an approximation (A4.4, A6.1-A6.3).

---

## B. Amazon Associates readiness (public pages)

Pages: Operating Agreement https://affiliate-program.amazon.com/help/operating/agreement ; Program Policies https://affiliate-program.amazon.com/help/operating/policies ; Participation page https://affiliate-program.amazon.com/help/operating/participation/ ; Help topic https://affiliate-program.amazon.com/help/node/topic/G7MJTPEP9NC3YKMG ; Creators API https://affiliate-program.amazon.com/creatorsapi/docs/en-us/introduction . "Program Policies" content below is labelled by the section names returned by the fetch tool.

- **B1** Qualifying-sales window for a new application: 180 days. Help topic G7MJTPEP9NC3YKMG. "Once you've applied, you have 180 days to refer a sale through one of your Associates links."
- **B2** Sales needed for review. Same page. "Once you have referred three qualifying sales, we'll evaluate your application within a day or two" (fetch tool's wording). Rejection: "Your application can be withdrawn if there were not enough qualifying sales for 180 days".
- **B3** Dormancy. Same page. "Your account will be closed for dormancy when we take this action." (after 3 years without commission income, per search snippet only; the 3-year figure is UNVERIFIED by fetch).
- **B4** Disclosure phrase. Operating Agreement section 5. "You must clearly and prominently state the following" ... "As an Amazon Associate I earn from qualifying purchases." Placement: "on your Site or any other location where Amazon may authorize your display or other use of Program Content."
- **B5** Do not misrepresent the relationship. Operating Agreement section 5. "You will not misrepresent or embellish our relationship with you."
- **B6** Amazon may check the site. Operating Agreement section 12. May "review, monitor, crawl, and otherwise investigate your Site to verify compliance with this Agreement."
- **B7** Links must be the tagged format. Operating Agreement section 1. "The links must properly use the special 'tagged' link formats we provide and comply with this Agreement."
- **B8** Site must not be unsuitable. Participation page, requirement 1. "You will ensure that your site is not unsuitable (as described in Section 2 of the Operating Agreement)."
- **B9** No artificial clicks. Participation requirement 27. "You will not artificially generate clicks or impressions on your site"
- **B10** No self-purchase. Participation requirement 29. "You will not purchase any Product(s) through Special Links for use by you or for resale or commercial use of any kind."
- **B11** No altering Amazon functionality. Participation requirement 17. "You will not modify, redirect, suppress, or substitute the operation of any button, link, or other feature of the Amazon Site."
- **B12** Price display is conditional. Program Policies, Participation Requirements section 2. "your Site may only show prices and availability if:" (the conditions list was not captured; owner must read the full list).
- **B13** Price timestamp. IP License section 2(i). "You will include a date/time stamp adjacent to your display of pricing or availability information" and the disclaimer "Product prices and availability are accurate as of the date/time indicated and are subject to change."
- **B14** Caching limit. IP License section 2(h). "You may store other Product Advertising Content that does not consist of images for caching purposes for up to 24 hours" then "you must immediately thereafter refresh and re-display the Product Advertising Content".
- **B15** Images not cached. IP License section 2(h). "You will not store or cache Product Advertising Content consisting of an image"
- **B16** Content must come via the APIs. IP License section 2(b). "You may obtain Product Advertising Content by making calls to Creators API or PA API."
- **B17** Link back. IP License section 2(c)(iii). "You will link each use of Product Advertising Content to, and only to, the relevant page of an Amazon Site"
- **B18** No price tracking or alerts. Participation Requirements section 2(y). "your Site must not have price tracking and/or price alerting functionality."
- **B19** Price comparison must show lowest new price. Participation Requirements section 2. "you must display both the lowest "new" price and, if we provide it to you, the lowest "used" price"
- **B20** No Amazon reviews or stars. Participation Requirements section 2(t). "You will not display or otherwise use any of our customer reviews or star ratings, in part or in whole, on your Site"
- **B21** Creators API eligibility. Creators API intro. "Have at least 10 qualifying sales within the past 30 days to access the PA API through the Creators API"
- **B22** No resale of Program Content. Participation Requirements section 6(b). "You will not sell, resell, redistribute, sublicense, or transfer any Program Content"
- **B23** Qualifying purchases tied to violations are disqualified. Commission Income Statement section 2. "Qualifying Purchases are disqualified whenever they occur in connection with a violation"

**Mark for owner review (may change or account-specific).**
- B1-B3: application window and sales count are as shown on the help page today; search snippets also mention a 180-day shipped/paid rule from 2026-04-14 and restrictions on paid or boosted ads; these snippet claims were not confirmed by fetch.
- B12-B20, B21: policy text is revised often; confirm the conditions of B12 and whether B18 (price tracking), B20 (reviews) and B15 (images) affect ValueScope's design (a price-per-nutrient ranking sorted by price may be read as price comparison or tracking; this is an interpretation for the owner, not an Amazon statement).
- The rule on whether manually entered, non-API prices are allowed is not in any quote above.
- Account-specific: approval status, marketplace, Creators API access.

---

## C. Cloudflare (developers.cloudflare.com)

- **C1** Workers Free: 100,000 requests/day. https://developers.cloudflare.com/workers/platform/limits/ . "Accounts on the Workers Free plan have a daily request limit of 100,000 requests, resetting at midnight UTC."
- **C2** CPU per request on Free: same page. "CPU time per HTTP request | 10 ms"
- **C3** Subrequests on Free: same page. "Subrequests per invocation | 50"
- **C4** Cron Triggers: same page. "Number of Cron Triggers per account | 5 | 250" (Free is first value). ValueScope's 3 crons fit under 5 on Free.
- **C5** Cron semantics. https://developers.cloudflare.com/workers/configuration/cron-triggers/ . "Cron Triggers execute on UTC time." and "To respond to a Cron Trigger, you must add a "scheduled" handler to your Worker."
- **C6** Static assets are free and unlimited requests. https://developers.cloudflare.com/workers/platform/pricing/ footnote 3. "Requests to static assets are free and unlimited."
- **C7** Static assets limits. Workers limits page. "Files per Worker version | 20,000 | 100,000" (Free first) and "Individual file size | 25 MiB | 25 MiB".
- **C8** Static assets config. https://developers.cloudflare.com/workers/static-assets/ . "You can upload static assets (HTML, CSS, images and other files) as part of your Worker"; an `assets` section sets `directory` and optional `binding`.
- **C9** Exceeding limits. Pricing page states for KV/Hyperdrive "If you exceed any one of these limits, further operations of that type will fail with an error." The Workers-requests-over-limit behaviour was not stated explicitly there (UNVERIFIED).
- **C10** Custom Domains. https://developers.cloudflare.com/workers/configuration/routing/custom-domains/ . "Custom Domains are routes to a domain or subdomain within a Cloudflare zone where the Worker is the origin." Requires "An active Cloudflare zone."
- **C11** Custom Domain vs Routes. Same page. "Unlike Routes, Custom Domains point all paths of a domain or subdomain to your Worker." Creating one will "generate an Advanced Certificate on your target zone."
- **C12** D1 Free limits. https://developers.cloudflare.com/d1/platform/limits/ . "10 (Free)" databases per account; "500 MB (Free)" max database size; "5 GB (Free)" storage per account; "50 (Free)" queries per Worker invocation; Time Travel "7 days (Free)".
- **C13** D1 Free daily quotas. https://developers.cloudflare.com/d1/platform/pricing/ . Rows read "5 million / day"; rows written "100,000 / day"; storage "5 GB (total)".
- **C14** D1 over the daily limit. Same page. "When your account hits the daily read and/or write limits, you will not be able to run queries against D1." Resets daily at 00:00 UTC. At the storage cap you must delete data before adding or altering tables/indexes.
- **C15** Queues on Free. https://developers.cloudflare.com/queues/platform/pricing/ . The pricing table has a "Workers Free" column: "10,000 operations/day included"; retention "24 hours (non-configurable)"; "An operation is counted for each 64 KB of data that is written, read, or deleted." The page has no single sentence saying Free is supported; the column is the evidence.
- **C16** Queues limits. https://developers.cloudflare.com/queues/platform/limits/ . "10,000 per account" queues; message size "128 KB"; consumer batch "100 messages"; "Message retries | 100"; retention "non-configurable at 24 hours for the Workers Free plan".
- **C17** Dead letter queues. https://developers.cloudflare.com/queues/configuration/dead-letter-queues/ . Defined "within your consumer configuration" via `dead_letter_queue`; delivered "when they reach the configured retry limit"; if named DLQ is missing, "Cloudflare automatically creates that queue in the same jurisdiction as the source queue"; without a DLQ messages are "deleted permanently."
- **C18** Migrations. https://developers.cloudflare.com/d1/reference/migrations/ . "Creating migrations will keep a record of applied migrations in the `d1_migrations` table found in your database." "Files are listed in sequential order."
- **C19** `migrations apply` flags. https://developers.cloudflare.com/workers/wrangler/commands/d1/ . "This command will prompt you to confirm the migrations you are about to apply." `--local`: "Execute commands/files against a local DB for use with wrangler dev". `--remote`: "Execute commands/files against a remote DB for use with wrangler dev --remote". (Descriptions as returned; the `--remote` description is the docs' own wording.)
- **C20** Time Travel restore. https://developers.cloudflare.com/d1/reference/time-travel/ . "up to 30 days in the past (Workers Paid plan) or 7 days (Workers Free plan)." "Restoring a database to a specific point-in-time is a destructive operation, and overwrites the database in place." Command returns a previous bookmark allowing undo. CLI: `d1 time-travel restore` "Restore a database back to a specific point-in-time".
- **C21** Export before risky changes. Wrangler D1 page. `d1 export`: "Export the contents or schema of your database as a .sql file".
- **C22** Worker rollback. https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/ . "You can roll back to a previously deployed version of your Worker using Wrangler or the Cloudflare dashboard." "Resources connected to your Worker will not be changed during a rollback." Rollback is blocked if connected resources were deleted or modified, e.g. a queue.
- **C23** Zero Trust seats are counted per authenticated user. https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/ . "A user consumes a seat when they perform an authentication event." and "Inactive users do not count towards billing."
- **C24** Access policies. https://developers.cloudflare.com/cloudflare-one/policies/access/ . "Cloudflare Access determines who can reach your application by applying the Access policies you configure."

**Implication notes (no external fact claimed):** D1 migrations have no documented rollback command on the pages read; use Time Travel (C20), export (C21) and forward-fix migrations. Worker rollback does not revert D1 data (C22). Remote apply is a user-approval action in CLAUDE.md.

---

## UNVERIFIED, needs owner review

Section A:
1. 21 CFR 101.9 / 101.12 / 101.36 / 101.105 primary text (eCFR blocked). In particular the exact current calorie methods; a search summary stated the methods include Atwater factors and "general factors of 4, 4, and 9" with a modified carbohydrate treatment (2 kcal/g for soluble non-digestible carbohydrate), but this is not a verified quote.
2. ODS fact sheets (all): omega-3 definitions (ALA, EPA, DHA), no DRI for EPA/DHA, ALA adequate intake, EPA/DHA amounts varying between supplements, the vitamin D 1 mcg = 40 IU conversion, "IU on older labels". A search snippet reported: "No amounts are set for EPA or DHA"; not fetched.
3. Supplements: that a serving may contain several units and amounts are per serving (A8.2).
4. Unit pricing in general terms; no primary source found.
5. RACC definition text itself (the guide only uses the term).
6. Whether the 2% omission statement (A6.8) reflects the current rule wording.

Section B:
7. Conditions list after "your Site may only show prices and availability if:".
8. The 2026-04-14 180-day shipped-and-paid rule and paid/boosted-ad disqualification (search snippet).
9. 3-year dormancy maintenance-fee detail; appeal window of 5 business days; termination on 7 days' notice (search snippet).
10. Any rule on non-API (manually entered) price data; eligibility of a ranking site for Associates.

Section C:
11. Cloudflare Zero Trust Free plan seat limit (a search summary said up to 50 users, from cloudflare.com/blog pages, not read). Cloudflare docs page read did not state it.
12. Behaviour when Workers Free daily requests are exceeded.
13. `migrations apply --remote` transaction/failure behaviour and any rollback guidance (not on pages read).

## Gaps
- eCFR text was never read; every CFR statement is second-hand via FDA guidance.
- No ODS source was read at all, so the omega-3 and IU material has no verified basis; consider retrieving it manually.
- Amazon price-display conditions (B12) incomplete; read the full Program Policies before building price UI.
- Zero Trust Free seat limit unverified from developers.cloudflare.com.
- FDA Dietary Supplement Labeling Guide chapters II/III and Q&A pages returned 404 at the tried URLs.
