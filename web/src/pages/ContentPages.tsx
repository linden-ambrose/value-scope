// Trust content (M44 launch wording, owner-approved direction). Describes ONLY what the code does today; nothing claims
// Amazon affiliation, approval, live prices, API access, credentials, endorsements, identities, addresses or partnerships,
// legal review or counsel approval. Contact wording is true whether or not the contact form is switched on.
import type { ComponentChildren } from "preact";
import type { MetricReasonCode } from "@valuescope/contracts";
import { Link } from "../site/router";
import { Breadcrumbs } from "../site/editorial";
import { ContactForm } from "./ContactForm";
import { effectiveText } from "../site/publication";


function Page(props: { title: string; lead?: string; crumb?: string; children: ComponentChildren }) {
  return (
    <article class="page prose">
      <Breadcrumbs trail={[{ href: "/", text: "Home" }, { text: props.crumb ?? props.title }]} />
      <h1 class="page-title" tabIndex={-1}>{props.title}</h1>
      {props.lead !== undefined ? <p class="lead">{props.lead}</p> : null}
      {props.children}
    </article>
  );
}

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
    <Page title="About ValueScope" crumb="About" lead="ValueScope is an independently operated educational website about reading Nutrition Facts and Supplement Facts labels and comparing products by nutrient ratios.">
      <p>It explains labels and the arithmetic of nutrient ratios. It does not give medical or dietary advice, and a ratio is not a recommendation.</p>
      <h2 id="today">What ValueScope offers today</h2>
      <ul>
        <li>Plain-language <Link href="/learn">Learn</Link> guides to labels, serving sizes, units, missing data and nutrient ratios.</li>
        <li>A <Link href="/methodology">methodology</Link> page explaining how product rankings will be calculated and what they will not mean.</li>
        <li>A <Link href="/contact">contact form</Link> for questions and corrections, when it is available.</li>
      </ul>
      <h2 id="in-development">What is being developed</h2>
      <p>Product search, rankings by a ratio of any two nutrients (such as magnesium per sodium), product pages and side-by-side comparison are being developed. They are not available yet, and the site currently shows no product data. When they become available, rankings will use only values read from each product's own label, every value will be marked unverified, and products that cannot be ranked will be listed with the reason.</p>
      <h2 id="not-yet">What ValueScope does not do yet</h2>
      <ul class="not-yet">
        {NOT_YET.map((t) => <li key={t}>{t}</li>)}
      </ul>
      <h2 id="who">Who runs ValueScope</h2>
      <p>ValueScope is an independently operated website, run by an individual under the ValueScope name. To reach the operator, use the <Link href="/contact">contact form</Link>.</p>
      <p>ValueScope is not affiliated with, endorsed by or sponsored by Amazon, any other retailer, or any brand shown.</p>
    </Page>
  );
}

export function MethodologyPage() {
  return (
    <Page title="Methodology" lead="How ValueScope decides what can be ranked, how the numbers are calculated and what they do not mean.">
      <p class="notice">Product rankings are being developed and are not available on the site yet. This page describes how they are designed to work.</p>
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
        <li>The site currently shows no product data; rankings are not available yet.</li>
        <li>ValueScope is not medical advice.</li>
      </ul>
      <p>More background: <Link href="/learn/how-valuescope-reads-labels">How ValueScope reads labels</Link>.</p>
    </Page>
  );
}

export function PrivacyPage() {
  return (
    <Page title="Privacy" lead="ValueScope is designed to need very little about you. This page describes what the site and its server actually do today.">
      <h2 id="browser">In your browser</h2>
      <p>ValueScope's code keeps one item in this browser's local storage, named <code>valuescope.recentNutrients.v1</code>. It holds up to eight nutrients you recently chose to rank by (their internal names, such as <code>protein</code>), so they can be listed first in the nutrient selector. The list is updated when a ranking starts, including one opened from a shared link, even if that ranking then fails. It contains no search text, contact message or other identifier. The list itself is never sent to ValueScope's server; only the two nutrients of a ranking you request are sent, as part of that request. It has no automatic expiry and stays until you clear this site's data in your browser. If your browser blocks storage, the site works without it.</p>
      <h2 id="servers">On ValueScope's server</h2>
      <ul>
        <li>ValueScope has no accounts. It asks for an email address only if you send a message with the <Link href="/contact">contact form</Link> (see below).</li>
        <li>In the current release new searches are switched off. Search text you submit reaches the server only so that it can reply, and it is not stored, because this release has no database.</li>
        <li>There are no rate-limit counters and no IP address hashes in the current release.</li>
        <li>ValueScope is hosted using Cloudflare Workers. Cloudflare may process technical information, including IP addresses, requested URLs, and security-related information, to deliver, operate, and protect the website. For details, see <a href="https://www.cloudflare.com/privacypolicy/" rel="noopener noreferrer">Cloudflare's Privacy Policy</a>.</li>
      </ul>
      <h2 id="contact-form">Contact form</h2>
      <ul>
        <li>If you use the <Link href="/contact">contact form</Link>, it collects your name (optional), your email address, a subject and your message.</li>
        <li>The form says on the <Link href="/contact">Contact page</Link> whether it is available. While it is unavailable, nothing can be sent.</li>
        <li>When you send a message, Cloudflare's email service delivers it to the operator's designated Gmail mailbox. ValueScope's server does not store your message and does not log its contents.</li>
        <li>Contact messages in that mailbox are cleaned up automatically once a month. A conversation becomes eligible for clean-up when at least three calendar months have passed since its latest message, so any reply, from you or from ValueScope, restarts that period. Eligible conversations are moved to the mailbox's Trash, so a conversation can stay in the active mailbox for up to about four months. Gmail ordinarily deletes messages in Trash permanently after about another 30 days. Copies in Google's own backup systems are governed by Google's policies, and ValueScope does not control them.</li>
        <li>A conversation placed under a legal hold, for example because of a dispute or a legal request, is excluded from the ordinary clean-up for as long as the hold applies. A reply that Gmail does not group into its conversation is handled by hand under the same policy.</li>
        <li>Please do not include health or other sensitive information in your message.</li>
        <li>Any reply is sent to the email address you give.</li>
        <li>Your message is not saved in your browser's storage.</li>
      </ul>
      <h2 id="future">If search processing is enabled in a future release</h2>
      <p>This release does not store your searches. If a future release stores search data, this page will state what is kept and for how long before that release goes live.</p>
      <h2 id="retention">Retention</h2>
      <p>This release stores no searches and no rate-limit counters. How contact messages are handled and how long they are kept is described under <Link href="/privacy#contact-form">Contact form</Link> above.</p>
      <h2 id="no-tracking">No tracking</h2>
      <p>ValueScope's own code sets no cookies and loads no analytics, advertising or other third-party scripts. Its only use of browser storage is the recently used nutrients list described above. Product images, when shown, load directly from the retailer's image server without sending this site as the referrer. Links to retailer listings open the retailer's own site, which has its own privacy policy.</p>
      <h2 id="legal">Who is responsible and your rights</h2>
      <p>ValueScope is operated by an individual under the ValueScope name, who decides how the information described on this page is used. You can ask to access, correct or delete information we hold about you, including a message you sent, by using the <Link href="/contact">contact form</Link>. We will handle such requests as required by applicable law.</p>
      <h2 id="categories">Information collected and third parties</h2>
      <p>In this release, ValueScope's server can receive only the search text you submit (used to answer that request and not stored) and, if you send a message, what you type into the contact form (name if given, email address, subject and message). Cloudflare, which hosts the site and delivers contact messages, processes technical information as described above. A message you send is also held by Gmail, the email provider that hosts the operator's mailbox, under Google's policies. The recently used nutrients list described under In your browser stays in your browser. If product images are shown in a future release, your browser loads them directly from the retailer's image server, which receives your IP address and the image request under its own privacy policy.</p>
      <h2 id="dnt">Do Not Track</h2>
      <p>ValueScope does not track visitors across other websites, so it does not change its behaviour in response to Do Not Track signals.</p>
      <h2 id="changes">Changes and effective date</h2>
      <p>We will post any change on this page and update the effective date. {effectiveText("This policy")}</p>
    </Page>
  );
}

export function TermsPage() {
  return (
    <Page title="Terms of use" lead="Please read these short terms before relying on ValueScope.">
      <h2 id="information">Information only</h2>
      <p>ValueScope provides general information about nutrition and supplement labels for comparison only. It is not medical, nutritional or dietary advice, and it is not a substitute for advice from a doctor, registered dietitian or other qualified health professional. A ratio is arithmetic on label values, not a recommendation to buy or consume any product. Talk to a qualified professional before changing your diet or supplements.</p>
      <h2 id="accuracy">Accuracy</h2>
      <p>Product values on ValueScope, when shown, are read automatically from images of product labels. They can be incomplete or wrong and are not independently verified. A missing value is not a zero. ValueScope does not promise that any value, ranking or comparison is accurate, complete or current. Always check the label on the product itself before relying on a value.</p>
      <h2 id="trademarks">Names and trademarks</h2>
      <p>Product names, brands and trademarks belong to their owners and are used only to identify products. ValueScope is not affiliated with, endorsed by or sponsored by any manufacturer, brand or retailer, and showing a product is not an endorsement of it.</p>
      <h2 id="operator">Operator</h2>
      <p>These terms apply to the ValueScope website (valuescope.shop), an independently operated educational website run by an individual under the ValueScope name.</p>
      <h2 id="acceptable-use">Acceptable use</h2>
      <p>Please do not misuse the site, for example by trying to disrupt it or get around its limits, or by sending unlawful, abusive or automated messages through the contact form.</p>
      <h2 id="effective">Effective date</h2>
      <p>{effectiveText("These terms")}</p>
      <h2 id="liability">Limitation of liability</h2>
      <p>To the fullest extent permitted by law, the operator is not liable for loss arising from your use of, or reliance on, information on this site. Nothing in these terms excludes or limits any liability that cannot be excluded or limited by law.</p>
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
      <p>Affiliate links and commissions are not active. Before any affiliate link appears, this page will be updated and a clear disclosure will appear next to the links themselves.</p>
    </Page>
  );
}

export function NotFoundPage() {
  return (
    <article class="page prose">
      <h1 class="page-title" tabIndex={-1}>Page not found</h1>
      <p class="lead">We could not find that page.</p>
      <p><Link href="/">Go to the home page</Link> or <Link href="/learn">browse the Learn guides</Link>.</p>
    </article>
  );
}
