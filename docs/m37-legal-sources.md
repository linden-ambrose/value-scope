# M37 Legal Sources Register (North Carolina, other states, federal, visitor-location)

**Purpose:** a primary-source register for the owner's request to check ValueScope (https://valuescope.shop)
against North Carolina law. It also covers Virginia (within the M37 research scope; statute research only), federal law and
laws keyed to where visitors live. It feeds the M37 legal/editorial review (`docs/m37-legal-editorial-review.md`).

**Date checked:** 2026-10-20 (every entry below, unless noted).

**NOT LEGAL ADVICE.** An AI research agent compiled this, not a lawyer. Some quotes are "as returned": the
fetch tool extracted or summarised the page, so re-check the official text before relying on the wording.
"Applies" or "does not apply" below means *as read from the text*, not a legal opinion. Any item marked
NEEDS COUNSEL requires a licensed attorney.

**Site facts assumed (first release):**
- Operator and audience: a free, ad-free site run by an individual (the operator; name withheld) under the brand
  "ValueScope" (home state withheld). It is open to US visitors, including NC and CA residents,
  and is not directed to children.
- Content and data: it ranks products by nutrient ratios read (OCR) from label images. The public catalog is
  empty. There are no accounts, cookies or analytics, and no server-side storage of searches. Local storage
  holds nutrient choices only. Cloudflare Workers may process IP addresses and URLs.
- Contact form (not yet active): collects name (optional), email, subject and message, and emails them to the
  operator. Planned retention is 3 months after the last substantive message.
- Money: no prices and no affiliate links yet. Amazon Associates is possible later.
- Possible future data: stored search texts and hashed IP counters.

Status vocabulary: **enacted law** / **proposed bill** / **regulator guidance** / **general interpretation** /
**needs counsel**.

---

## 1. Source register

Quotes are verbatim from the official page unless marked "(as returned)". All checked 2026-10-20.

### North Carolina

| ID | Citation | URL | Status | Quote | Scope / thresholds |
|---|---|---|---|---|---|
| L1 | N.C.G.S. § 75-1.1(a)-(b) (UDTPA) | https://www.ncleg.gov/enactedlegislation/statutes/html/bysection/chapter_75/gs_75-1.1.html | enacted law | "unfair or deceptive acts or practices in or affecting commerce, are declared unlawful." / "commerce" includes "all business activities, however denominated" (as returned) | No size threshold. Turns on "in or affecting commerce". Learned-profession services are excluded. |
| L2 | N.C.G.S. § 75-61(1) "Business" | https://www.ncleg.gov/EnactedLegislation/Statutes/HTML/BySection/Chapter_75/GS_75-61.html | enacted law | "A sole proprietorship, partnership, corporation, association, or other group, however organized and whether or not organized to operate at a profit." | Expressly covers sole proprietorships and non-profit-seeking operations. No size threshold. Government is excluded. |
| L3 | N.C.G.S. § 75-61(10) "Personal information" | same as L2 | enacted law | "A person's first name or first initial and last name in combination with identifying information as defined in G.S. 14-113.20(b)." | Name + an identifier. Public directories and public government records are excluded. |
| L4 | N.C.G.S. § 14-113.20(b)(8), (13) | https://www.ncleg.gov/EnactedLegislation/Statutes/HTML/BySection/Chapter_14/GS_14-113.20.html | enacted law | "Electronic identification numbers, email names or addresses, internet account numbers, or internet identification names." | Through L3, **name + email address = "personal information"** under Art. 2A, except where § 75-65 excludes it (L7). |
| L5 | N.C.G.S. § 75-61(14) "Security breach" | same as L2 | enacted law | "An incident of unauthorized access to and acquisition of unencrypted and unredacted records or data containing personal information where illegal use of the personal information has occurred or is reasonably likely to occur or that creates a material risk of harm to a consumer." (as returned) | Covers encrypted data only if the key is also taken. |
| L6 | N.C.G.S. § 75-64(a)-(b) (records disposal) | https://www.ncleg.gov/EnactedLegislation/Statutes/HTML/BySection/Chapter_75/GS_75-64.html | enacted law | "Any business that conducts business in North Carolina and any business that maintains or otherwise possesses personal information of a resident of North Carolina must take reasonable measures to protect against unauthorized access" | No size threshold. Reaches any "business" holding NC residents' PI. (b)(2) requires policies for "destruction or erasure of electronic media". GLBA, HIPAA and FCRA entities are exempt under (e). |
| L7 | N.C.G.S. § 75-65(a) (breach notice) | https://www.ncleg.gov/enactedlegislation/statutes/html/bysection/chapter_75/gs_75-65.html | enacted law | "personal information shall not include electronic identification numbers, email names or addresses, internet account numbers, internet identification names, parent's legal surname prior to marriage, or a password unless this information would permit access to a person's financial account or resources." | Applies to a business that "owns or licenses personal information of residents of North Carolina". Notice is due "without unreasonable delay". **The email exclusion is limited to "the purposes of this section"** (verified in the page text). |
| L8 | N.C.G.S. § 75-65(e1), (f) | same as L7 | enacted law | (e1): "the business shall notify without unreasonable delay the Consumer Protection Division of the Attorney General's" Office (as returned) | (e1): the AG's Consumer Protection Division is notified whenever affected persons are. (f): if more than 1,000 persons are notified at once, the AG and the nationwide consumer reporting agencies are also notified (as returned). |
| L9 | SB 1022 (2025-2026 Session), "Consumer Privacy Act", Edition 1 | https://www.ncleg.gov/sessions/2025/bills/senate/html/s1022v1.html | **proposed bill** | "Has annual revenue of twenty-five million dollars ($25,000,000) or more" (as returned) | Would create Ch. 75F. Applies only with $25M+ revenue **and** either 100,000+ NC consumers, or 25,000+ consumers with >50% of revenue from data sales. Would be effective 2027-01-01 if enacted. |
| L10 | SB 1022 bill status | https://www.ncleg.gov/BillLookUp/2025/S1022 | proposed bill (not enacted) | "Re-ref Com On Appropriations/Base Budget" (5/5/2026) | Filed 4/30/2026. Passed 1st reading 5/4/2026. Last action 5/5/2026. No ratification or Session Law. |
| L11 | Related NC bills: SB 757 "Consumer Privacy Act"; HB 462 "Personal Data Privacy/Social Media Safety" | https://www.ncleg.gov/BillLookUp/2025/S757 ; https://www.ncleg.gov/BillLookUp/2025/H462 | proposed bills (not enacted) | S757: "Ref To Com On Rules and Operations of the Senate" (3/26/2025). H462: "Re-ref Com On Commerce and Economic Development" (4/29/2025). | Neither was ratified (as returned). |
| L12 | N.C. General Statutes index | https://www.ncleg.gov/Laws/GeneralStatutes/Index/ | enacted law (index) | Chapter list runs "Chapter 75E" then Chapter 76 (as returned) | **No Chapter 75F** exists, so no NC comprehensive privacy act is codified. |

### Virginia

| ID | Citation | URL | Status | Quote | Scope / thresholds |
|---|---|---|---|---|---|
| L13 | Va. Code § 59.1-576(A) (VCDPA applicability) | https://law.lis.virginia.gov/vacode/title59.1/chapter53/section59.1-576/ | enacted law | "during a calendar year, control or process personal data of at least 100,000 consumers" / "control or process personal data of at least 25,000 consumers and derive over 50 percent of gross revenue from the sale of personal data." | Covers persons that do business in VA or target VA residents, **and** meet one of the two thresholds. |
| L14 | Va. Code § 59.1-575 (VCDPA definitions) | https://law.lis.virginia.gov/vacode/title59.1/chapter53/section59.1-575/ | enacted law | "Personal data" means "any information that is linked or reasonably linkable to an identified or identifiable natural person." | "Consumer" means a VA resident acting in an individual or household context. |
| L15 | Va. Code § 18.2-186.6 (breach notice) | https://law.lis.virginia.gov/vacode/title18.2/chapter6/section18.2-186.6/ | enacted law | "shall disclose any breach of the security of the system following discovery or notification of the breach" ... "to the Office of the Attorney General and any affected resident of the Commonwealth without unreasonable delay." (as returned) | Covers an "individual or entity" ("Individual" = natural person) that owns or licenses computerized PI. PI is name + SSN, driver's licence/state ID, financial account with access code, passport or military ID (as returned). **Email is not listed.** (E): if more than 1,000 persons are notified, the AG and nationwide CRAs are also notified. |
| L16 | Va. Code § 59.1-200(A), (A)(14) (VCPA) | https://law.lis.virginia.gov/vacode/title59.1/chapter17/section59.1-200/ | enacted law | "The following fraudulent acts or practices committed by a supplier in connection with a consumer transaction are hereby declared unlawful" / "(14) Using any other deception, fraud, false pretense, false promise, or misrepresentation" | Requires a "supplier" and a "consumer transaction" (L17). |
| L17 | Va. Code § 59.1-198 ("Supplier") | https://law.lis.virginia.gov/vacode/title59.1/chapter17/section59.1-198/ | enacted law | "'Supplier' means a seller, lessor, licensor, or professional that advertises, solicits, or engages in consumer transactions" | A free information site with no sales is likely outside it today. An affiliate model could change that (NEEDS COUNSEL). |
| L18 | Va. Code § 59.1-69(B)-(C) (assumed/fictitious names) | https://law.lis.virginia.gov/vacode/title59.1/chapter17/section59.1-69/ | enacted law | "No person shall conduct or transact business in the Commonwealth under any assumed or fictitious name" (as returned) | Requires filing a certificate "in the office of the clerk of the Commission" (the SCC; as returned). No size threshold. No own-name exception was shown. (C) bars using such a name to misrepresent geographic origin. |

### Federal

| ID | Citation | URL | Status | Quote | Scope / thresholds |
|---|---|---|---|---|---|
| L19 | 15 U.S.C. § 45(a)(1), (n) (FTC Act § 5) | https://www.govinfo.gov/content/pkg/USCODE-2023-title15/html/USCODE-2023-title15-chap2-subchapI-sec45.htm | enacted law | "unfair or deceptive acts or practices in or affecting commerce, are hereby declared unlawful." / unfair only if it "causes or is likely to cause substantial injury to consumers which is not reasonably avoidable by consumers themselves" | No size threshold. Turns on "in or affecting commerce". |
| L20 | 16 CFR § 255.5(a) (Endorsement Guides) | https://www.govinfo.gov/content/pkg/CFR-2025-title16-vol1/xml/CFR-2025-title16-vol1-sec255-5.xml (2025-01-01 CFR edition; eCFR was blocked) | regulator guidance (FTC guides interpreting § 5) | "such connection must be disclosed clearly and conspicuously." (as returned) | Applies when a material connection exists between the endorser and the seller, e.g. an affiliate commission. |
| L21 | FTC, "FTC's Endorsement Guides: What People Are Asking" | https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking | regulator guidance | "You should disclose your relationship to the retailer clearly and conspicuously on your site." / "The closer the disclosure is to your recommendation, the better." (as returned) | Covers affiliate links. Sample wording: "I get commissions for purchases made through links in this post." |
| L22 | FTC, ".com Disclosures" (March 2013) | https://www.ftc.gov/business-guidance/resources/com-disclosures-how-make-effective-disclosures-digital-advertising (PDF text extracted locally) | regulator guidance | "Place the disclosure as close as possible to the triggering claim." / "A hyperlink that leads to a disclosure should be labeled clearly and conspicuously." | Covers online advertising disclosures, including hyperlinked ones. |
| L23 | 16 CFR § 312.2 (COPPA definitions) | https://www.govinfo.gov/content/pkg/CFR-2025-title16-vol1/xml/CFR-2025-title16-vol1-sec312-2.xml | enacted law (rule) | "Web site or online service directed to children" means a "commercial Web site or online service, or portion thereof, that is targeted to children." (as returned) | Under-13s. A general-audience site is covered only on actual knowledge (L24). This is the 2025-01-01 edition; the rule was amended in 2025 (see UNVERIFIED). |
| L24 | FTC, "Complying with COPPA: FAQs", A.12 | https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions | regulator guidance | "COPPA covers operators of general audience websites or online services only where such operators have actual knowledge" (as returned) | The page notes the rule "was amended on April 22, 2025". |
| L25 | 15 U.S.C. § 7702(2), (17) (CAN-SPAM definitions) | https://www.govinfo.gov/content/pkg/USCODE-2023-title15/html/USCODE-2023-title15-chap103-sec7702.htm | enacted law | "any electronic mail message the primary purpose of which is the commercial advertisement or promotion" / "does not include a transactional or relationship message." | Only commercial email is covered. Transactional or relationship messages are carved out of the "commercial" definition. |
| L26 | 15 U.S.C. § 7704(a)(5)(A) | https://www.govinfo.gov/content/pkg/USCODE-2023-title15/html/USCODE-2023-title15-chap103-sec7704.htm | enacted law | "a valid physical postal address of the sender." | Required **only in a "commercial electronic mail message"**. |
| L27 | ADA.gov, "Guidance on Web Accessibility and the ADA" (2022-03-18) | https://www.ada.gov/resources/web-guidance/ | regulator guidance | "Title III prohibits discrimination against people with disabilities by businesses open to the public." / "The Department of Justice does not have a regulation setting out detailed standards." (as returned) | Covers Title III public accommodations. Whether a website-only business is one is unsettled (general interpretation). |
| L28 | DOJ Title II web rule (28 CFR Part 35, subpart H) fact sheet | https://www.ada.gov/resources/2024-03-08-web-rule/ | enacted law (rule) | "the rule applies to all state and local governments" (as returned) | Public entities only, **not ValueScope**. A 2026 interim final rule moved compliance to 2027-04-26 / 2028-04-26 (as returned). |
| L29 | 15 U.S.C. § 1125(a)(1)(A) (Lanham Act) | https://www.govinfo.gov/content/pkg/USCODE-2023-title15/html/USCODE-2023-title15-chap22-subchapIII-sec1125.htm | enacted law | "as to the affiliation, connection, or association ... or as to the origin, sponsorship, or approval" (as returned) | False endorsement / false association in commerce. No size threshold. |
| L30 | 21 U.S.C. § 343-2(a) (DSHEA third-party literature) | https://www.govinfo.gov/content/pkg/USCODE-2023-title21/html/USCODE-2023-title21-chap9-subchapIV-sec343-2.htm | enacted law | "shall not be defined as labeling when used in connection with the sale of a dietary supplement to consumers" (as returned) | Concerns literature used **in connection with sale**. ValueScope does not sell, so it is likely not relevant (see §2). |

### Visitor-location (California)

| ID | Citation | URL | Status | Quote | Scope / thresholds |
|---|---|---|---|---|---|
| L31 | Cal. Bus. & Prof. Code § 22575(a)-(b) (CalOPPA) | Statute text from the Appendix of the CA AG's "Making Your Privacy Practices Public" (May 2014): https://oag.ca.gov/sites/all/files/agweb/pdfs/cybersecurity/making_your_privacy_practices_public.pdf (leginfo.legislature.ca.gov returned HTTP 403) | enacted law (text via AG reprint) | "An operator of a commercial Web site or online service that collects personally identifiable information through the Internet about individual consumers residing in California ... shall conspicuously post its privacy policy" | **No size or revenue threshold.** Triggered by a "commercial" site collecting PII of CA residents. Violation only after "fails to post its policy within 30 days after being notified of noncompliance." |
| L32 | § 22575(b)(1)-(7) (required contents) | same as L31 | enacted law (text via AG reprint) | "(5) Disclose how the operator responds to Web browser 'do not track' signals ... if the operator engages in that collection." / "(6) Disclose whether other parties may collect personally identifiable information" | Required elements: (1) PII categories and the third parties it is shared with; (2) the review/change process, if one exists; (3) how material changes are notified; (4) effective date; (5) DNT response; (6) third-party tracking; (7) a hyperlink may satisfy (5). |
| L33 | § 22577 (PII definition, per AG summary) | same as L31, p. "Introduction" | regulator guidance (summarising statute) | PII includes "A first and last name." and "An e-mail address." | The contact form's name + email are PII under CalOPPA. |
| L34 | § 22576 (violation standard, per AG summary) | same as L31 | regulator guidance | violation "either knowingly and willfully or negligently and materially." | Applies to the posted policy's terms too, so the operator must follow what it posts. |
| L35 | CA AG, "Making Your Privacy Practices Public", conspicuous link | same as L31 | regulator guidance | "Use a conspicuous link on your homepage containing the word 'privacy.'" | This is the best-practice wording. The statutory "conspicuously post" text (§ 22577(b)) was not extractable (UNVERIFIED U3). |
| L36 | CA AG, 2013 privacy legislation (AB 370) | https://oag.ca.gov/privacy/privacy-legislation/leg2013 | regulator guidance | "how it responds to a web browser Do Not Track signal or similar mechanism" (as returned) | Confirms the DNT element (b)(5)-(6). |
| L37 | CA AG CalOPPA sample notice letter (2012-10-26) | https://oag.ca.gov/system/files/attachments/press_releases/CalOPPA%20Letter_0.pdf | regulator guidance | "violations of CalOPPA may result in penalties of up to $2,500 for each violation" | Enforced through the UCL (B&P § 17206). |

**Count:** 37 register entries verified against official pages, some "as returned".

---

## 2. Applicability to ValueScope (first release)

| Law | Conclusion | Reason (thresholds) |
|---|---|---|
| NC UDTPA § 75-1.1 (L1) | **Uncertain** | No size threshold. It turns on "in or affecting commerce" ("all business activities"). A free, ad-free site may fall outside. An affiliate link would make commerce more likely. Either way, accuracy of claims is the prudent baseline. NEEDS COUNSEL on reach to an operator based outside NC. |
| NC disposal § 75-64 (L6) | **Likely applies once the contact form is live** | "Business" includes a sole proprietorship "whether or not organized to operate at a profit" (L2). An NC visitor's name + email is "personal information" (L3+L4), and the § 75-65 email carve-out does not extend to § 75-64. With no size threshold, it is triggered by *possessing* an NC resident's PI. Before the form is live there is no PI. **Uncertain:** whether an individual hobby operator is a "sole proprietorship" (NEEDS COUNSEL). Treat it as applying. |
| NC breach § 75-65 (L7-L8) | **Likely does not apply to contact-form data** | Name + email is excluded "for the purposes of this section" unless it gives access to financial accounts. The form collects nothing in L4's other categories. It would apply if future data included e.g. passwords that give financial access, or account numbers. |
| NC SB 1022 / Ch. 75F (L9-L12) | **Does not apply (not law)** | Proposed bill, in Senate Appropriations since 5/5/2026, not ratified. Even if enacted, the $25M revenue threshold excludes ValueScope. |
| VCDPA § 59.1-575 et seq. (L13-L14) | **Does not apply** | Requires 100,000+ VA consumers per year, or 25,000+ with >50% of revenue from data sales. ValueScope has neither. Re-check if hashed IP counters or search logs push it near 100,000 VA consumers (IP-derived data may be "reasonably linkable"). |
| VA breach § 18.2-186.6 (L15) | **Likely does not apply to contact-form data** | It covers individuals ("natural person") too, but PI is name + SSN, licence, financial account, passport or military ID. Email is not listed. |
| VCPA § 59.1-200 (L16-L17) | **Likely does not apply now** | Requires a "supplier" in a "consumer transaction". There are no sales today. **Uncertain** once affiliate links exist (NEEDS COUNSEL). |
| VA assumed name § 59.1-69 (L18) | **Research only** | Statute research: under this statute, trading under a brand rather than one's own name may be an "assumed or fictitious name"; whether a free site is "conduct[ing] or transact[ing] business" is unclear. It is not a website publication item. Whether any home-state filing applies to the operator is N4 (counsel). |
| FTC Act § 5 (L19) | **Applies in substance; jurisdiction uncertain** | No threshold. A free site may be outside "commerce", but the FTC standard (no deceptive claims, no unfair data practices) is the governing benchmark for accuracy claims, OCR caveats and privacy statements. Treat it as applying. |
| Endorsement Guides 255.5 (L20-L22) | **Not yet; applies when affiliate links go live** | There is no material connection today. |
| COPPA (L23-L24) | **Likely does not apply** | The site is not directed to children (under 13) and has no actual knowledge. It would apply if the operator learns a contact message is from a child under 13 (delete it, do not reply with data collection). The 2025 amendments were not reviewed. |
| CAN-SPAM (L25-L26) | **Likely does not apply to replies** | A reply to a visitor's own contact message is not "commercial advertisement or promotion". The postal-address duty is limited to commercial email. It would apply to any future newsletter or promotional email. |
| CalOPPA (L31-L37) | **Uncertain on "commercial"; prudent to comply** | No size threshold. It applies to an operator of a "commercial Web site" collecting PII (name/email per L33) of CA residents. "Commercial" was not found defined in the extracted text. A free, ad-free site may not be commercial; with affiliate links it very likely is. The contact form collects PII, so drafting the policy to CalOPPA now costs little. |
| ADA Title III (L27-L28) | **Uncertain (interpretation)** | There is no DOJ Title III web regulation. Whether a website-only operator is a "public accommodation" depends on the federal circuit. The Title II rule covers governments only. WCAG 2.1 AA is a defensible voluntary target. |
| Lanham § 1125(a) (L29) | **Relevant to presentation** | Brand names and logos must not imply affiliation or sponsorship. Nominative fair use is case law (general interpretation, NEEDS COUNSEL for edge cases). |
| 21 U.S.C. § 343-2 (L30) | **Likely not relevant** | It is an exemption for literature used in connection with *selling* supplements. ValueScope does not sell, and nothing found makes an information-only comparison site "labeling". FDA jurisdiction over a non-seller site was not established (UNVERIFIED U7). |
| Medical/OCR disclaimers | **No specific statute found** | No statute requiring a medical or OCR disclaimer was found. FTC § 5 (and possibly NC § 75-1.1) governs whether accuracy or health implications are deceptive. Disclaimers help avoid a misleading net impression but do not cure a false claim (general interpretation). |
| Terms (browsewrap/clickwrap) | **General interpretation; NEEDS COUNSEL** | No primary statutory source was found on the allowed domains. Courts often decline to enforce browsewrap terms without notice and assent. ValueScope has no accounts, so its terms are browsewrap. Do not rely on them for liability limits without counsel. |

---

## 3. Jurisdiction summary

- **North Carolina:**
  - *Applies:* § 75-64 disposal duties for NC residents' name + email (no threshold; likely, once the form
    is live).
  - *Uncertain:* UDTPA § 75-1.1 reach (commerce; operator outside NC).
  - *Likely not:* § 75-65 breach notice for contact data, because of the email carve-out.
  - *Not law:* SB 1022 / SB 757 / HB 462 are proposed only. SB 1022's threshold would exclude this site; no threshold
    was recorded for SB 757 or HB 462 (L11).
  - NC is **not** assumed to be the operator's domicile. NC law reaches the site mainly through NC
    visitors' data or NC-affecting conduct.
- **Virginia** (within the M37 research scope; statute research only):
  - *Does not apply:* VCDPA (thresholds).
  - *Likely not:* breach statute (email is not PI); VCPA (no consumer transaction yet).
  - *Research only:* the state's assumed-name statute (L18); applicability to the operator is N4.
  - *No VA records-disposal statute for private operators was found* (UNVERIFIED U5).
- **Federal:**
  - *Benchmark:* FTC § 5 truthfulness and privacy-promise accuracy.
  - *Later:* Endorsement Guides once affiliate links exist; CAN-SPAM only for commercial email.
  - *Likely not:* COPPA (not child-directed).
  - *Unsettled:* ADA Title III web obligations.
  - *Presentation:* Lanham § 1125(a) for brand use.
- **Visitor-location:** CalOPPA has no threshold and is the main source of required privacy-policy
  contents. Whether a free site is "commercial" is uncertain. Comply prudently. Other states (Delaware,
  Nevada) could not be checked on allowed domains (UNVERIFIED U4).

---

## 4. Specific answers

**(a) Is a public postal address legally required for this site?**
No source verified here requires a postal address *on the website*.
- **CAN-SPAM** requires "a valid physical postal address of the sender" (L26), but only inside a
  *commercial* email. Replies to contact messages are not commercial (L25).
- **CalOPPA**'s required elements (L32) contain **no address requirement**. Contact details are not among
  (b)(1)-(7).
- **Assumed-name statutes** (e.g. L18) concern state filings, not website disclosure.
- **VCDPA** (which would require contact methods in its notice) does not apply (L13).
- **Federal law** may require address disclosure in specific commercial contexts not present here.
  - The FTC Mail Order Rule was not checked.
  - The Amazon Associates programme terms may impose their own disclosures: contractual, not statutory,
    and not reviewed.

So the residual answer is **UNVERIFIED / NEEDS COUNSEL**, not "never".

**(b) What must the privacy policy contain under the laws that apply?**
- **CalOPPA** (prudent to comply; L32):
  1. the categories of PII collected (name optional, email, subject/message content; IP and URLs processed
     by Cloudflare) and the categories of third parties it may be shared with (hosting/CDN provider,
     email delivery provider);
  2. the process to review and request changes, *if* one exists (e.g. an email request);
  3. how material changes are notified;
  4. the effective date;
  5. the response to Do Not Track signals: ValueScope does no cross-site tracking, so say so;
  6. whether other parties may collect PII about online activities across sites (state whether Cloudflare
     or any embed does);
  7. a conspicuous homepage link containing the word "privacy" (L35, AG guidance).
- **FTC § 5** (L19): every statement must be true, including "no cookies/analytics", local storage scope,
  the 3-month retention and the deletion practice. CalOPPA § 22576 (L34) also makes failing to follow the
  posted policy a violation.
- **NC § 75-64** (L6): no policy text is mandated, but there must be internal "policies and procedures"
  for erasing electronic records. Stating the 3-month retention and deletion is consistent with this.
- **Not required today:** VCDPA-style rights, opt-outs and controller contact disclosures (VCDPA does not
  apply), and COPPA notices (not child-directed).

**(c) Breach notification if contact emails were exposed.**
- **NC § 75-65** (L7): name + email is excluded "unless this information would permit access to a
  person's financial account or resources". Ordinary contact data likely triggers no statutory notice. If
  notice is given anyway, (e1) requires notifying the NC AG Consumer Protection Division, and (f) adds the
  AG and CRAs when more than 1,000 persons are notified.
- **VA § 18.2-186.6** (L15): email is not a listed element. Likely no statutory duty for name + email.
- **CA:** the CA breach statute (Civ. Code § 1798.82, which may cover a username/email *with* a password)
  was not fetched (leginfo returned 403; UNVERIFIED U2). The form collects no passwords.
- **Message bodies:** these may contain anything a visitor types (e.g. health or financial details). That
  could change the analysis case by case (NEEDS COUNSEL if it happens).
- **Practice:** voluntary notice and FTC § 5 fairness are good practice.

**(d) Affiliate disclosure requirements when activated.**
- **The rule:** 16 CFR 255.5: "such connection must be disclosed clearly and conspicuously" (L20).
- **FTC FAQ (L21):**
  - disclose "clearly and conspicuously on your site";
  - put it close to the recommendation ("The closer the disclosure is to your recommendation, the better");
  - sample text: "I get commissions for purchases made through links in this post";
  - a separate page or link alone is weak.
- **.com Disclosures (L22):** "as close as possible to the triggering claim". Any disclosure hyperlink
  "should be labeled clearly and conspicuously".
- **Also:**
  - Amazon Associates' own required disclosure wording is contractual and was not reviewed (UNVERIFIED U8).
  - Once commissions exist, the VCPA, NC § 75-1.1 and CalOPPA "commercial" analyses tilt toward
    applicability.

**(e) Governing-law choice.** **NEEDS COUNSEL. No state is selected here.** Relevant facts for counsel:
- the operator is an individual (home state withheld; give it to counsel privately);
- the owner asked about NC;
- visitors are nationwide;
- browsewrap terms may not bind visitors at all (§2), so a choice-of-law clause in browsewrap terms may
  have limited effect;
- consumer-protection and privacy statutes generally apply by visitor or resident location regardless of
  any clause.

---

## 5. UNVERIFIED and NEEDS COUNSEL

**UNVERIFIED (could not confirm from an allowed primary source on 2026-10-20):**
- U1. The current eCFR text of 16 CFR 255, 312 and 316. ecfr.gov redirected to `unblock.federalregister.gov`
  (bot block). The 2025-01-01 govinfo CFR edition was used instead. Any 2025-2026 amendments are not reflected.
- U2. leginfo.legislature.ca.gov (all pages) and oag.ca.gov/privacy/privacy-laws returned HTTP 403.
  - The CalOPPA text comes from the AG's 2014 reprint. Amendments after 2014 are not checked.
  - The § 22577 definitions ("commercial", "conspicuously post") were not extracted verbatim.
  - The CA breach statute (Civ. Code § 1798.82) and the CCPA thresholds (Civ. Code § 1798.140) were not
    fetched.
- U3. The statutory "conspicuously post" hyperlink requirement (§ 22577(b)). Only the AG best-practice
  wording (L35) is verified.
- U4. Other no-threshold website privacy-policy statutes (e.g. Delaware 6 Del. C. § 1205C; Nevada NRS
  603A.340). Not on the allowed domain list, so not checked.
- U5. Any Virginia private-sector records-disposal statute equivalent to NC § 75-64. None found. Not
  searched exhaustively.
- U6. The 2025 amended COPPA Rule text and its compliance date (the FTC FAQ notes the 2025-04-22 amendment
  only).
- U7. Whether FDA asserts jurisdiction over a non-selling comparison site's content. No source found.
- U8. Amazon Associates operating-agreement disclosure and address terms (contractual; not on allowed
  domains).
- U9. The FTC Mail Order Rule and any other federal web address-disclosure rule (not checked).
- U10. 16 CFR 316.3 (primary-purpose rule). ecfr was blocked, so the statutory definitions (L25) were used.
- U11. Whether the ada.gov 2022 web guidance (L27) remains current DOJ policy. The page was live on
  2026-10-20, but no withdrawal check was done.

**NEEDS COUNSEL:**
- N1. Whether an unpaid individual hobby operator is a "business"/"sole proprietorship" under N.C.G.S.
  § 75-61(1), and whether NC law reaches an operator based outside NC (personal jurisdiction, extraterritoriality).
- N2. Whether a free, ad-free site is "in or affecting commerce" (NC § 75-1.1; FTC Act § 5), and whether
  affiliate links change that.
- N3. Whether ValueScope is a "commercial Web site" under CalOPPA before monetisation.
- N4. Whether using "ValueScope" requires an assumed-name filing in the operator's home state at this stage
  (owner action, with the relevant state filing office or counsel).
- N5. Governing-law and venue clause, and browsewrap enforceability of the Terms.
- N6. ADA Title III exposure for a website-only operator in the relevant federal circuit.
- N7. Nominative fair use and non-endorsement wording for brand names and label images (Lanham Act
  § 1125(a)), and copyright in label photographs. Copyright was not researched.
- N8. Breach analysis if contact-message bodies contain sensitive data.
- N9. Re-assessment before storing search texts or hashed IP counters (VCDPA "reasonably linkable"
  personal data; CalOPPA categories; retention).

**Blocked sources:**
- ecfr.gov: redirect to the federalregister unblock page.
- leginfo.legislature.ca.gov: HTTP 403.
- oag.ca.gov/privacy/privacy-laws: HTTP 403.
- Other oag.ca.gov pages and PDFs worked.
