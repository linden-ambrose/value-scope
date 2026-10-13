import type { AnyRankedItem, AvailabilityState } from "@valuescope/contracts";
import {
  NOT_AVAILABLE, basisLabel, formatCostPerGramMinor, formatGrams, formatMoney, formatProteinPerDollar, formatQuantity,
  formatServings, freshnessLabel, packCountNote, rankStatusPresentation, safeImageSrc, safeProductHref,
  unrankableReasonText, unverifiedReasonText, verificationView, warningText,
} from "../lib";

function availabilityText(a: AvailabilityState): string {
  switch (a) {
    case "in_stock": return "In stock";
    case "out_of_stock": return "Out of stock";
    case "limited": return "Limited availability";
    default: return "Availability unknown";
  }
}

/** lib formatters say "$"; replace with the item's own currency so non-USD prices are never labelled in dollars. */
function perUnit(text: string, currency: string | null): string {
  if (currency === "USD") return text;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return NOT_AVAILABLE;
  return text.replace(/ ?g\/\$$/, ` g per 1 ${currency}`).replace(/ per \$$/, ` per 1 ${currency}`);
}

/** "dollar" only for USD listings; otherwise a neutral word, since currency is per item. */
function unitWord(currency: string | null): string {
  return currency === "USD" ? "dollar" : "unit of currency";
}

export function ItemCard({ item, nowMs }: { item: AnyRankedItem; nowMs: number }) {
  const view = verificationView(item);
  const { rankText } = rankStatusPresentation(item);
  const { product, price, nutrition } = item;
  const href = safeProductHref({ asin: product.asin, productUrl: product.productUrl });
  const img = safeImageSrc(product.imageUrl);
  const money = formatMoney(price.amountMinor, price.currency);
  const priceAge =
    price.freshness !== null && price.observedAt !== null
      ? freshnessLabel({ state: price.freshness, asOf: price.observedAt }, nowMs)
      : "price age not available";
  const estimate = item.rankStatus === "ranked_unverified";
  const comp = item.rankStatus === "unrankable" ? null : item.computation;
  const metrics = item.rankStatus === "unrankable" ? null : item.metrics;
  const packNote = packCountNote(comp);
  const badgeClass =
    "badge " + (view.generic ? "badge-verified" : item.rankStatus === "unrankable" ? "badge-none" : "badge-estimate");

  return (
    <article class={`item item-${item.rankStatus}`} data-product-id={item.productId} tabIndex={-1}>
      {img !== null ? (
        <img class="item-img" src={img} alt="" width={72} height={72} loading="lazy" referrerpolicy="no-referrer" />
      ) : null}
      <div class="item-body">
        <h3 class="item-title">{product.title ?? "Untitled product"}</h3>
        <p class="item-meta">
          {rankText !== null ? <span class="rank">{rankText}</span> : null}
          {rankText !== null ? " " : null}
          <span class={badgeClass}>{view.statusLabel}</span>
          {product.brand !== null && product.brand !== "" ? <span class="brand"> Brand: {product.brand}</span> : null}
        </p>
        {view.note !== undefined ? <p class="item-note">{view.note}</p> : null}
        {estimate ? (
          <p class="item-note">Estimate: some inputs are unverified, so this value is not comparable to the verified ranking.</p>
        ) : null}

        <dl class="facts">
          <dt>Price</dt>
          <dd>
            {money ?? "Price not available"} <span class="muted">({priceAge})</span>
          </dd>
          <dt>Availability</dt>
          <dd>{availabilityText(price.availability)}</dd>
          <dt>Protein</dt>
          <dd>
            {nutrition !== null && nutrition.proteinGPerBasis !== null
              ? `${formatGrams(nutrition.proteinGPerBasis)} ${basisLabel(nutrition.basis)}`
              : `Protein ${NOT_AVAILABLE}`}
            {nutrition !== null && nutrition.matchedName !== null ? (
              <span class="muted"> (matched to: {nutrition.matchedName})</span>
            ) : null}
          </dd>
          {comp !== null ? (
            <>
              <dt>Package</dt>
              <dd>
                {formatQuantity(comp.netQuantityG, comp.netQuantityMl)}, {formatServings(comp.servingsTotal)}, pack of {comp.packCount}
                {packNote !== null ? <span class="muted"> ({packNote})</span> : null}
              </dd>
            </>
          ) : null}
          {metrics !== null ? (
            <>
              <dt>Total protein{estimate ? " (estimate)" : ""}</dt>
              <dd>{formatGrams(metrics.totalProteinG)}</dd>
              <dt>Protein per {unitWord(price.currency)}{estimate ? " (estimate)" : ""}</dt>
              <dd>{perUnit(formatProteinPerDollar(metrics.proteinPerDollar), price.currency)}</dd>
              <dt>Cost per gram of protein{estimate ? " (estimate)" : ""}</dt>
              <dd>{formatCostPerGramMinor(metrics.costPerGramProteinMinor, price.currency)}</dd>
              <dt>Product grams per {unitWord(price.currency)}</dt>
              <dd>{metrics.productGramsPerDollar === null ? NOT_AVAILABLE : perUnit(`${formatGrams(metrics.productGramsPerDollar)} per $`, price.currency)}</dd>
            </>
          ) : null}
        </dl>

        {item.rankStatus === "unrankable" ? (
          <div class="reasons">
            <h4>Why this is not rankable</h4>
            <ul>
              {item.reasons.map((r, i) => <li key={`${i}-${r.code}`}>{unrankableReasonText(r)}</li>)}
            </ul>
          </div>
        ) : null}
        {item.rankStatus === "ranked_unverified" ? (
          <div class="reasons">
            <h4>Why this is an estimate</h4>
            <ul>
              {item.unverifiedReasons.map((r) => <li key={r}>{unverifiedReasonText(r)}</li>)}
            </ul>
          </div>
        ) : null}

        <h4 class="sr-only">Verification</h4>
        <ul class="aspects" aria-label="Verification details">
          {view.aspects.map((a) => (
            <li key={a.key} class={a.verified ? "aspect-yes" : "aspect-no"}>
              <span aria-hidden="true">{a.verified ? "✓ " : "✗ "}</span>
              {a.label}: {a.verified ? "verified" : "not verified"}
            </li>
          ))}
        </ul>

        {item.warnings.length > 0 ? (
          <ul class="warnings" aria-label="Warnings">
            {item.warnings.map((w) => (
              <li key={w}>
                <span aria-hidden="true">{"⚠ "}</span>
                Warning: {warningText(w)}
              </li>
            ))}
          </ul>
        ) : null}

        {href !== null ? (
          <p>
            <a class="item-link" href={href} target="_blank" rel="noopener noreferrer nofollow">
              View on Amazon (opens Amazon in a new tab)
            </a>
          </p>
        ) : null}
      </div>
    </article>
  );
}
