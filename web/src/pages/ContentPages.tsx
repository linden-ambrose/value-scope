// Trust content (M34 editorial drafts). Describes ONLY what the code does today. Owner-dependent details are marked
// [OWNER REVIEW] and legal clauses [LEGAL REVIEW]; nothing claims Amazon affiliation, approval, live prices, API access,
// credentials, endorsements, identities, addresses or partnerships.
import type { ComponentChildren } from "preact";
import type { MetricReasonCode } from "@valuescope/contracts";
import { Link } from "../site/router";
import { Breadcrumbs, DraftStatus } from "../site/editorial";
import { ContactForm } from "./ContactForm";
import { effectiveText } from "../site/publication";

export const TRUST_UPDATED = "2026-10-20";

function Page(props: { title: string; lead?: string; crumb?: string; children: ComponentChildren }) {
  return (
    <article class="page prose">
      <Breadcrumbs trail={[{ href: "/", text: "Home" }, { text: props.crumb ?? props.title }]} />
      <h1 class="page-title" tabIndex={-1}>{props.title}</h1>
      {props.lead !== undefined ? <p class="lead">{props.lead}</p> : null}
      <DraftStatus updated={TRUST_UPDATED} label="Editorial draft, pending owner review" />
      {props.children}
    </article>
  );
}
export const Owner = () => <strong class="owner-review">[OWNER REVIEW]</strong>;
export const Legal = () => <strong class="owner-review legal-review">[LEGAL REVIEW]</strong>;

/** Plain-words explanation of every existing MetricReasonCode (codes unchanged; shown on Methodology). */
export const REASON_EXPLAINED: Readonly<Record<MetricReasonCode, string>> = {
  no_nutrition_match: "No usable Nutrition Facts or Supplement Facts label is stored for the product (none was found, or it could not be read reliably). Database records do not count.",
  nutrition_pending: "Nutrition data for the product is not ready yet. This is not a zero.",
  missing_numerator: "The label has no usable value for the top nutrient of the ratio: it is not on the label, could not be read, failed a plausibility check, or is only a trace (for example \"less than 1 g\"), which is not an exact amount.",
  missing_denominator: "The label has no usable value for the bottom nutrient of the ratio, for the same reasons (including trace amounts).",
  zero_denominator: "The bottom nutrient is printed as zero, and a ratio cannot divide by zero.",
  incompatible_basis: "The two values are not on one comparable basis (for example, the label does not say what amount they refer to, or weight and volume would have to be mixed).",
  incomparable_currency: "A price is in a different currency. ValueScope does not convert currencies. (Price ratios are not available today.)",
  price_unavailable: "No usable current price exists for the product. (Price ratios are not available today.)",
  package_quantity_unverified: "The ratio needs a package size, and package sizes read from label photos are not confirmed, so none is used.",
  unverifiable: "The ratio needs a confirmed link between the label and a purchasable offer, such as a price. No such link exists yet.",
  invalid_input: "The stored data for the product could not be used safely.",
};

const NOT_YET: readonly string[] = [
  "Rank by price, such as protein per unit of currency. No label is yet linked to a specific purchasable offer with a current price.",
  "Show live prices, price history, price tracking or price alerts.",
  "Calculate whole-package totals or per-unit prices from label photos (package quantities read this way are not confirmed).",
  "Confirm label values. Every value is an unverified reading of a label photo.",
  "Filter by product form, dietary attributes or price.",
  "Convert international units (IU) into weights, or convert currencies.",
  "Give medical, dietary or purchasing advice.",
  "Take part in any affiliate programme or earn commission from links.",
];

export function AboutPage() {
  return (
    <Page title="About ValueScope" crumb="About" lead="ValueScope ranks products by nutrient ratios using values read from their own Nutrition Facts or Supplement Facts labels.">
      <p>It is an informational comparison tool. It does the arithmetic of dividing one label value by another and shows its working. It does not give medical or dietary advice, and a ratio is not a recommendation.</p>
      <h2 id="today">What ValueScope does today</h2>
      <ul>
        <li>Searches products and ranks them by a ratio of any two tracked nutrients, such as magnesium per sodium.</li>
        <li>Ranks only products whose own label photo was read and passed checks; every value is marked unverified.</li>
        <li>Lists every product that could not be ranked, with the reason.</li>
        <li>Shows product pages with each nutrient read from the label, its state (amount, zero, trace, not on the label or unreadable) and any warnings.</li>
        <li>Compares up to four products from one search side by side.</li>
        <li>Explains labels and ratios in the <Link href="/learn">Learn</Link> guides.</li>
      </ul>
      <h2 id="not-yet">What ValueScope does not do yet</h2>
      <ul class="not-yet">
        {NOT_YET.map((t) => <li key={t}>{t}</li>)}
      </ul>
      <p>The public catalog may be empty until authorised product data exists.</p>
      <h2 id="who">Who runs ValueScope</h2>
      <p>ValueScope is an independent website operated by an individual under the ValueScope name. To reach the operator, use the <Link href="/contact">contact form</Link>.</p>
      <p>ValueScope is not affiliated with, endorsed by or sponsored by Amazon, any other retailer, or any brand shown.</p>
    </Page>
  );
}

export function MethodologyPage() {
  return (
    <Page title="Methodology" lead="How ValueScope decides what can be ranked, how the numbers are calculated and what they do not mean.">
      <h2 id="label-first">Label-first eligibility</h2>
      <p>A product can be ranked only when a photo of its own Nutrition Facts or Supplement Facts label was read successfully and passed the checks below. Nutrition records from general food databases (a government nutrient database or a community food database) are never used for ranking, and they do not count towards the "with label data" hints in the nutrient selector.</p>
      <h2 id="ocr">OCR uncertainty</h2>
      <p>Label values come from automatic text recognition (OCR) of label photos. Each value is marked "Unverified (read from label image)". A label is not used when its text was read with low confidence, no panel was found, its serving basis is unclear, more than one panel could not be told apart, or no nutrient could be read safely. Single values that are implausible for the serving (for example, a nutrient heavier than the serving it is in) are discarded rather than guessed.</p>
      <p>If a label appears to show a different flavour or net weight from the product listing, a warning is shown on the product page. These warnings do not block ranking.</p>
      <h2 id="bases">Serving bases</h2>
      <p>Both nutrients of a ratio come from the same label and the same basis (per serving, per 100 g or per 100 ml), so the serving size cancels out. A per-serving label is used only when its serving is a weight, a volume or a count of units. One product's basis is never converted into another's. Package totals are not calculated from label photos, because package quantities read this way are not confirmed.</p>
      <h2 id="missing-data">Missing data</h2>
      <p>A missing or unreadable value is never treated as zero. A printed zero stays zero. Products that cannot be ranked are listed as "could not be ranked", with one or more of these reasons:</p>
      <dl class="reason-list">
        {(Object.keys(REASON_EXPLAINED) as MetricReasonCode[]).map((code) => (
          <div key={code} class="reason-item" data-reason={code}>
            <dt><code>{code}</code></dt>
            <dd>{REASON_EXPLAINED[code]}</dd>
          </div>
        ))}
      </dl>
      <h2 id="ranking">Ranking</h2>
      <p>ValueScope calculates every ratio and its rank in one place, on its server. The pages show those results exactly as calculated; filters only hide results outside a range you choose, and table sorting only reorders rows. Nothing is recalculated in your browser. A ratio is arithmetic on label values: it is not a recommendation, and higher is not automatically better.</p>
      <h2 id="limits">Limits</h2>
      <ul>
        <li>Price metrics are unavailable until prices can be linked to a specific labelled product.</li>
        <li>At most the first 100 products of a search are considered for one ranking, and the nutrient hints cover the same products. The page says so when a search has more.</li>
        <li>A label photo may show an older formula or a different variant than the one on sale.</li>
        <li>The public catalog may be empty until authorised product data exists.</li>
        <li>ValueScope is not medical advice.</li>
      </ul>
      <p>More background: <Link href="/learn/how-valuescope-reads-labels">How ValueScope reads labels</Link>.</p>
    </Page>
  );
}

export function PrivacyPage() {
  return (
    <Page title="Privacy" lead="ValueScope is designed to need very little about you. This draft describes what the site and its server actually do today.">
      <h2 id="browser">In your browser</h2>
      <p>The nutrients you chose recently are kept only in this browser's local storage, so they can be listed first in the nutrient selector. They are not sent to ValueScope's server, and you can remove them by clearing this site's data in your browser.</p>
      <h2 id="servers">On ValueScope's server</h2>
      <ul>
        <li>ValueScope has no accounts. It asks for an email address only if you send a message with the <Link href="/contact">contact form</Link> (see below).</li>
        <li>In the current release the search text you submit is sent to the server only to answer that request. It is not stored, because this release has no database.</li>
        <li>There are no rate-limit counters and no IP address hashes in the current release.</li>
        <li>ValueScope is hosted using Cloudflare Workers. Cloudflare may process technical information, including IP addresses, requested URLs, and security-related information, to deliver, operate, and protect the website. For details, see <a href="https://www.cloudflare.com/privacypolicy/" rel="noopener noreferrer">Cloudflare's Privacy Policy</a>.</li>
      </ul>
      <h2 id="contact-form">Contact form</h2>
      <ul>
        <li>If you use the <Link href="/contact">contact form</Link>, it collects your name (optional), your email address, a subject and your message.</li>
        <li>When the form is available, your message is delivered by email to the site operator through Cloudflare's email service. Until then, the form is switched off and nothing is sent.</li>
        <li>ValueScope's server does not store your message and does not log its contents.</li>
        <li>When the contact form is switched on, your message will be delivered by Cloudflare's email service to the operator's Gmail mailbox. The ValueScope website will store no message bodies. A monthly clean-up will move conversations whose latest message is at least three calendar months old to the mailbox's Trash, so a conversation can stay in the active mailbox for up to about four months. Gmail permanently deletes Trash after up to 30 days. Copies in Google's own backup systems are governed by Google's policies, and ValueScope does not control them. Messages under a legal hold will be kept as long as legally necessary. Please do not include health or other sensitive information in your message. <Legal /></li>
        <li>Any reply is sent to the email address you give.</li>
        <li>Your message is not saved in your browser's storage.</li>
      </ul>
      <h2 id="future">If search processing is enabled in a future release</h2>
      <p>This release does not store your searches. If a future release stores search data, this page will state what is kept and for how long before that release goes live. This section does not describe the current release. This page will be updated before search processing is enabled. As the code is written today, enabling it would work as follows.</p>
      <ul>
        <li>The search text you submit would be stored without your identity: with the search and its results, and in a list of searched queries (the text as typed, a normalised form, request counts and timestamps). This would be used to avoid repeating the same search, to serve repeat searches from saved results and to manage search capacity.</li>
        <li>Stored search texts are not shown to other visitors. ValueScope does not suggest or display other visitors' searches.</li>
        <li>Requests would be rate limited with daily counters keyed by a one-way hash of your network address (for IPv6, of its network prefix). The hash is keyed with a secret salt when the operator has configured one; otherwise it is a plain, unsalted SHA-256 hash. <Owner /></li>
      </ul>
      <h2 id="retention">Retention</h2>
      <p>Not applicable to the current release, which stores no searches or counters. For a future release with search processing, retention rules for stored searches and rate-limit counters exist in the code, but they are not yet applied automatically: the scheduled clean-up currently runs in a report-only (dry-run) mode until the operator switches it on. Until then, such stored data may be kept indefinitely. <Owner /> <Legal /></p>
      <h2 id="no-tracking">No tracking</h2>
      <p>ValueScope's own code sets no cookies and loads no analytics, advertising or other third-party scripts. Product images, when shown, load directly from the retailer's image server without sending this site as the referrer. Links to retailer listings open the retailer's own site, which has its own privacy policy.</p>
      <h2 id="legal">Who is responsible and your rights</h2>
      <p>ValueScope is operated by an individual under the ValueScope name, who decides how the information described on this page is used. To ask what we hold about you, or to correct or delete a message you sent, use the <Link href="/contact">contact form</Link>. <Legal /></p>
      <h2 id="categories">Information collected and third parties</h2>
      <p>ValueScope can receive only the search text you submit (used to answer that request and not stored), what you type into the contact form (name if given, email address, subject and message) and the technical information that Cloudflare, which provides hosting and email delivery, processes as described above. Cloudflare handles this information. When the contact form is switched on, your message will also be held by Gmail, the email provider that hosts the operator's mailbox, under Google's policies. If product images are shown in a future release, your browser loads them directly from the retailer's image server, which receives your IP address and the image request under its own privacy policy. <Legal /></p>
      <h2 id="dnt">Do Not Track</h2>
      <p>ValueScope does not track visitors across other websites, so it does not change its behaviour in response to Do Not Track signals.</p>
      <h2 id="changes">Changes and effective date</h2>
      <p>We will post any change on this page and update the effective date. {effectiveText("This policy")}</p>
    </Page>
  );
}

export function TermsPage() {
  return (
    <Page title="Terms of use" lead="Please read these short draft terms before relying on ValueScope.">
      <h2 id="information">Information only</h2>
      <p>ValueScope provides general information about nutrition labels for comparison only. It is not medical, nutritional or dietary advice and is not a substitute for advice from a qualified health professional. A ratio is arithmetic on label values, not a recommendation. <Legal /></p>
      <h2 id="accuracy">Accuracy</h2>
      <p>Values are read automatically from images of product labels and may be incomplete or wrong. They are not independently verified. ValueScope does not promise that any value, ranking or comparison is accurate, complete or current; check the product's own label before relying on it. <Legal /></p>
      <h2 id="trademarks">Names and trademarks</h2>
      <p>Product names, brands and trademarks belong to their owners and are used only to identify products. ValueScope is not affiliated with, endorsed by or sponsored by any manufacturer, brand or retailer, and showing a product is not an endorsement of it. <Legal /></p>
      <h2 id="operator">Operator</h2>
      <p>These terms apply to the ValueScope website (valuescope.shop), operated by an individual under the ValueScope name.</p>
      <h2 id="acceptable-use">Acceptable use</h2>
      <p>Please do not misuse the site, for example by trying to disrupt it or get around its limits, or by sending unlawful, abusive or automated messages through the contact form.</p>
      <h2 id="effective">Effective date</h2>
      <p>{effectiveText("These terms")}</p>
      <h2 id="liability">Liability and governing law</h2>
      <p><Owner /> <Legal /> Limitation of liability and governing law are to be provided by the owner and reviewed by counsel before publication.</p>
    </Page>
  );
}

export function ContactPage() {
  return (
    <Page title="Contact" lead="Questions, corrections or a label that was read wrongly? Use the form below to send a message to ValueScope.">
      <ContactForm />
      <p class="hint">How the form handles your message is explained in the <Link href="/privacy#contact-form">privacy notice</Link>.</p>
      <h2 id="reporting">When reporting a wrong value</h2>
      <ul>
        <li>The product page link.</li>
        <li>The nutrient that looks wrong and the value printed on the physical label.</li>
        <li>Whether the label you have shows a different flavour, size or formula.</li>
      </ul>
      <p>Please do not send health information; ValueScope cannot give medical or dietary advice.</p>
    </Page>
  );
}

/** The Amazon Operating Agreement disclosure phrase (m34-sources B4). NOT ACTIVE: shown only inside the inactive template. */
export const ASSOCIATES_TEMPLATE_PHRASE = "As an Amazon Associate I earn from qualifying purchases.";

export function AffiliatePage() {
  return (
    <Page title="Affiliate disclosure" lead="ValueScope does not currently participate in any affiliate programme.">
      <h2 id="today">How links work today</h2>
      <p>Product pages may link to the retailer's listing so you can check details yourself. These links carry no affiliate tag, and ValueScope earns no commission or other payment from them or from any brand.</p>
      <p>ValueScope does not take part in any affiliate program and earns nothing from links on this site.</p>
      <p>ValueScope is not affiliated with, endorsed by or sponsored by Amazon, any other retailer or any brand shown. It does not display live prices and does not use any retailer's product API.</p>
      <h2 id="rankings">Rankings are not for sale</h2>
      <p>Rankings are calculated only from label values. No payment, link or relationship affects which product ranks where.</p>
      <h2 id="future">If this changes</h2>
      <p>Before any affiliate link appears, this page will be updated and a clear disclosure will appear next to the links themselves. <Legal /></p>
      <section class="inactive-template" aria-labelledby="template-title" data-active="false">
        <h3 id="template-title">Not active: to be used only after approval</h3>
        <p class="muted">The text below is a template for a possible future disclosure. It does not apply today, and ValueScope is not an Amazon Associate.</p>
        <blockquote class="template-text">
          <p>{`Template (inactive): "${ASSOCIATES_TEMPLATE_PHRASE}"`}</p>
        </blockquote>
        <p class="hint"><Owner /> <Legal /> Use only after written approval, and confirm current programme wording and placement rules first.</p>
      </section>
    </Page>
  );
}

export function NotFoundPage() {
  return (
    <article class="page prose">
      <h1 class="page-title" tabIndex={-1}>Page not found</h1>
      <p class="lead">We could not find that page.</p>
      <p><Link href="/">Go to the home page</Link>, <Link href="/learn">browse the Learn guides</Link> or <Link href="/search">start a search</Link>.</p>
    </article>
  );
}
