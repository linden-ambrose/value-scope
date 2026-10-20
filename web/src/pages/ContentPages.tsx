// Trust content. Plain, honest and short. Owner-dependent legal/contact details are marked [OWNER REVIEW]; nothing here claims
// Amazon Associates approval, API access, credentials, endorsements or citations.
import type { ComponentChildren } from "preact";
import { Link } from "../site/router";

function Page(props: { title: string; lead?: string; children: ComponentChildren }) {
  return (
    <article class="page prose">
      <h1 class="page-title" tabIndex={-1}>{props.title}</h1>
      {props.lead !== undefined ? <p class="lead">{props.lead}</p> : null}
      {props.children}
    </article>
  );
}
const Owner = () => <strong class="owner-review">[OWNER REVIEW]</strong>;

export function LearnPage() {
  return (
    <Page title="Learn about nutrient ratios" lead="A ratio divides one nutrient by another, so you can compare products on the balance you care about.">
      <h2>What a ratio tells you</h2>
      <p>Magnesium per sodium, for example, is milligrams of magnesium divided by milligrams of sodium in the same serving. A higher value means more magnesium for each milligram of sodium. Whether higher or lower is better depends on your goal, so you can reverse the order.</p>
      <h2>Serving bases</h2>
      <p>Labels state amounts per serving, per 100 g or per 100 ml. A ratio of two nutrients from the same label uses that label's own basis, so the serving size cancels out. We never convert one product's basis into another's; when bases differ in a comparison, we flag it.</p>
      <h2>Missing is not zero</h2>
      <p>If a nutrient is not on a label, or could not be read, the product is not ranked for ratios that need it. A printed zero is a real zero; a missing value is shown as missing.</p>
      <h2>Label readings can be wrong</h2>
      <p>Values are read from label photos by text recognition (OCR). That can misread a digit or a unit, so every value is marked unverified. Check the physical label before relying on a number.</p>
      <p><Link href="/methodology">See the full methodology</Link></p>
    </Page>
  );
}

export function AboutPage() {
  return (
    <Page title="About ValueScope" lead="ValueScope ranks products by nutrient ratios using values read from their Nutrition Facts labels.">
      <p>It is an informational comparison tool. It does not give medical or dietary advice, and it does not sell anything.</p>
      <h2>What works today</h2>
      <ul>
        <li>Searching products and ranking them by any ratio of two tracked nutrients.</li>
        <li>Product pages that show every nutrient read from a label, with its provenance and warnings.</li>
        <li>Side-by-side comparison of up to four products from one search.</li>
      </ul>
      <h2>What does not work yet</h2>
      <ul>
        <li>Price-based ratios (for example protein per dollar): prices are not yet linked to the labels we read.</li>
        <li>Filters for product form, dietary attributes and price.</li>
      </ul>
      <p>The public catalog may be empty until authorised product data exists.</p>
      <p>Who runs ValueScope: <Owner /> owner name and details to be added.</p>
    </Page>
  );
}

export function MethodologyPage() {
  return (
    <Page title="Methodology" lead="How ValueScope decides what can be ranked, and what the numbers mean.">
      <h2>Label-first eligibility</h2>
      <p>A product can be ranked only when a Nutrition Facts label image for it was read successfully and passed our checks. Nutrition records from general food databases are not used for ranking, and they do not count towards the "available in this search" hints.</p>
      <h2>OCR uncertainty</h2>
      <p>Label values come from automatic text recognition of label photos. Each value is marked "unverified (read from label image)". Values that look implausible for the serving size are discarded rather than guessed. Notes about possible variant differences (for example a different flavour on the label) are shown as warnings.</p>
      <h2>Serving bases</h2>
      <p>Both nutrients of a ratio come from the same label and the same basis (per serving, per 100 g or per 100 ml). Package totals are not calculated from label images, because package quantities read this way are not verified.</p>
      <h2>Missing data</h2>
      <p>A missing or unreadable value is never treated as zero. Products that lack either nutrient, or whose bottom nutrient is zero, are listed as "could not be ranked" with the reason.</p>
      <h2>Ranking</h2>
      <p>ValueScope calculates every ratio and its rank in one place. The pages show those results exactly as calculated; filters only hide results outside a range you choose, and never recalculate anything.</p>
      <h2>Limits</h2>
      <ul>
        <li>Price metrics are unavailable until prices can be linked to a specific labelled product.</li>
        <li>At most the first 100 products of a search are considered for one ranking.</li>
        <li>A label photo may show an older formula or a different variant than the one on sale.</li>
        <li>The public catalog may be empty until authorised product data exists.</li>
      </ul>
    </Page>
  );
}

export function PrivacyPage() {
  return (
    <Page title="Privacy" lead="ValueScope is designed to need very little about you.">
      <h2>In your browser</h2>
      <p>The nutrients you used recently are kept in your browser's local storage so they can be offered first. They never leave your device, and you can clear them by clearing site data.</p>
      <h2>On our systems</h2>
      <p>Search queries are stored without your identity so repeat searches can be served quickly and recent searches can be suggested. Requests are rate limited, which may involve short-lived technical data such as a hashed network address.</p>
      <h2>No tracking</h2>
      <p>The site sets no advertising or analytics cookies and loads no third-party trackers. Product images, when shown, load directly from the retailer's image server without sending this site as the referrer.</p>
      <p><Owner /> Data controller identity, retention periods, legal basis and contact for privacy requests to be confirmed by the owner.</p>
    </Page>
  );
}

export function TermsPage() {
  return (
    <Page title="Terms of use" lead="Please read these short terms before relying on ValueScope.">
      <ul>
        <li>ValueScope is for general information only. It is not medical, nutritional or purchasing advice.</li>
        <li>Values are read automatically from label images and may be wrong. Always check the product label and listing.</li>
        <li>Rankings depend on the data available at the time and may change or be incomplete.</li>
        <li>Product names and trademarks belong to their owners. Listing on ValueScope implies no endorsement.</li>
      </ul>
      <p><Owner /> Governing law, liability limits, operator identity and effective date to be provided by the owner.</p>
    </Page>
  );
}

export function ContactPage() {
  return (
    <Page title="Contact" lead="Questions, corrections or a label that was read wrongly? We would like to hear about it.">
      <p><Owner /> Contact email or form to be added by the owner. No contact address is published yet.</p>
      <p>When reporting a wrong value, please include the product page link and the nutrient that looks wrong.</p>
    </Page>
  );
}

export function AffiliatePage() {
  return (
    <Page title="Affiliate disclosure" lead="How links to retailers work on ValueScope.">
      <p>Product pages may link to the retailer's listing so you can check details yourself. These links currently carry no affiliate tag, and ValueScope does not earn a commission from them.</p>
      <p>ValueScope is not affiliated with, endorsed by or sponsored by any retailer or brand shown.</p>
      <p>If affiliate links are added in the future, this page and the links themselves will say so before that happens, and rankings will not depend on them.</p>
      <p><Owner /> Confirm the affiliate status and wording before publishing.</p>
    </Page>
  );
}

export function NotFoundPage() {
  return (
    <Page title="Page not found" lead="We could not find that page.">
      <p><Link href="/">Go to the home page</Link> or <Link href="/search">start a search</Link>.</p>
    </Page>
  );
}
