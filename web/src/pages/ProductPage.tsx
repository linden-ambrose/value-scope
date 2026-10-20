// /product/:id: summary first, then label provenance, warnings and a grouped, searchable nutrient table. Only label-derived
// nutrients are listed (label-first); they are always "unverified (read from label image)".
import { useEffect, useMemo, useState } from "preact/hooks";
import type { GetProductResponse, ProductNutrientView } from "@valuescope/contracts";
import { isProductId } from "../api/client";
import { failureText, useSite } from "../site/context";
import { Link } from "../site/router";
import { ProductImage } from "../site/ProductImage";
import { nutrientIndex } from "../search/options";
import { GROUPS, groupOf } from "../product/groups";
import {
  basisText, LABEL_STATE_TEXT, LABEL_UNVERIFIED, labelReasonText, labelWarningText, nutrientValueText, safeProductHref, servingText,
} from "../lib";

const STATUS: Readonly<Record<string, string>> = {
  present: "Unverified (label)", zero: "Unverified (label)", trace: "Unverified (label)",
  unavailable: "Missing, not zero", invalid: "Unreadable, not used", unmapped: "Not a tracked nutrient",
};

/** Summary order for the key measurements; any other present nutrient follows in label order. */
const KEY_ORDER = ["energy", "protein", "fat", "carbohydrate", "sugar", "fiber", "sodium"];
export const KEY_MEASURE_MAX = 6;
export function keyMeasurements(ns: readonly ProductNutrientView[]): ProductNutrientView[] {
  const present = ns.filter((n) => (n.state === "present" || n.state === "zero") && typeof n.amount === "number");
  const rank = (k: string) => { const i = KEY_ORDER.indexOf(k); return i === -1 ? KEY_ORDER.length : i; };
  return present.map((n, i) => ({ n, i })).sort((a, b) => rank(a.n.key) - rank(b.n.key) || a.i - b.i).slice(0, KEY_MEASURE_MAX).map((x) => x.n);
}

type Load =
  | { readonly phase: "loading" }
  | { readonly phase: "error"; readonly message: string; readonly notFound: boolean }
  | { readonly phase: "ok"; readonly body: GetProductResponse };

export function ProductPage(props: { readonly id: string }) {
  const site = useSite();
  const valid = isProductId(props.id);
  const [load, setLoad] = useState<Load>({ phase: "loading" });
  const [filter, setFilter] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!valid) return;
    const ctl = new AbortController();
    setLoad({ phase: "loading" });
    void site.client.getProduct(props.id, ctl.signal).then((o) => {
      if (ctl.signal.aborted) return;
      if (o.kind === "ok" || o.kind === "not_modified") setLoad({ phase: "ok", body: o.body });
      else setLoad({ phase: "error", message: failureText(o), notFound: o.kind === "api_error" && o.status === 404 });
    });
    return () => ctl.abort();
  }, [props.id, tick]);

  const idx = useMemo(() => nutrientIndex(site.registry.phase === "ready" ? site.registry.registry : null), [site.registry]);
  const back = <p class="back-link"><Link href={site.lastSearchHref}>Back to results</Link></p>;

  if (!valid || (load.phase === "error" && load.notFound)) {
    return (
      <div class="page">
        {back}
        <h1 class="page-title" tabIndex={-1}>Product not found</h1>
        <p>This product link is not valid or the product is not in our catalog.</p>
      </div>
    );
  }
  if (load.phase === "loading") {
    return <div class="page">{back}<h1 class="page-title" tabIndex={-1}>Product details</h1><p role="status">Loading product details...</p></div>;
  }
  if (load.phase === "error") {
    return (
      <div class="page">
        {back}
        <h1 class="page-title" tabIndex={-1}>Product details</h1>
        <div class="callout callout-error" role="alert">
          <p>{`The product could not be loaded. ${load.message}`}</p>
          <button type="button" class="btn" onClick={() => setTick((n) => n + 1)}>Try again</button>
        </div>
      </div>
    );
  }

  const { product, label } = load.body;
  const href = safeProductHref({ asin: product.asin, productUrl: product.productUrl });
  const nutrients: readonly ProductNutrientView[] = label?.nutrients ?? [];
  const nameOf = (n: ProductNutrientView): string => idx.get(n.key)?.label ?? n.originalName ?? n.key.replace(/_/g, " ");
  const f = filter.trim().toLowerCase();
  const visible = nutrients.filter((n) => f === "" || nameOf(n).toLowerCase().includes(f) || n.key.includes(f));
  const missing = nutrients.filter((n) => n.state === "unavailable" || n.state === "invalid").length;
  const serving = label !== undefined ? servingText(label) : null;
  const basis = label?.basis ? basisText(label.basis) : null;
  const keyMeasures = keyMeasurements(nutrients);

  return (
    <div class="page product-page">
      {back}
      <section class="product-summary" aria-labelledby="product-title">
        <ProductImage url={product.imageUrl} class="summary-img" />
        <div>
          <h1 id="product-title" class="page-title" tabIndex={-1}>{product.title ?? "Untitled product"}</h1>
          {product.brand !== null ? <p class="muted">{product.brand}</p> : null}
          <dl class="facts-grid">
            {product.asin !== null ? (<><dt>ASIN</dt><dd class="mono" data-testid="asin">{product.asin}</dd></>) : null}
            <dt>Label</dt>
            <dd>{label === undefined ? "No label evidence is stored for this product." : LABEL_STATE_TEXT[label.state]}</dd>
            <dt>Ranking</dt>
            <dd>{label?.eligible === true ? "Eligible for nutrient ratios (label-derived values)." : "Not ranked: no usable label."}</dd>
            {basis !== null ? (<><dt>Basis</dt><dd>{`Values are ${basis}${serving !== null ? ` (serving: ${serving})` : ""}, as printed.`}</dd></>) : null}
            <dt>Price</dt>
            <dd>Not shown. Prices are not linked to label data yet.</dd>
          </dl>
          {keyMeasures.length > 0 ? (
            <div class="key-measures">
              <h2 id="key-title" class="small-heading">{`Available measurements${basis !== null ? ` (${basis})` : ""}`}</h2>
              <ul aria-labelledby="key-title">
                {keyMeasures.map((n) => (
                  <li key={n.key} data-key={n.key}><span class="km-name">{nameOf(n)}</span> <strong class="km-value">{nutrientValueText(n)}</strong></li>
                ))}
              </ul>
              <p class="hint">{`${nutrients.filter((n) => n.state === "present" || n.state === "zero").length} measurements read from the label; all unverified.`}</p>
            </div>
          ) : null}
          {href !== null ? (
            <p><a href={href} target="_blank" rel="noopener noreferrer nofollow">View the listing on Amazon (opens a new tab)</a></p>
          ) : null}
        </div>
      </section>

      {label !== undefined ? (
        <section class="callout provenance-box" aria-labelledby="prov-title">
          <h2 id="prov-title">Where these values come from</h2>
          <p>{`${LABEL_UNVERIFIED}. The values below were read automatically (OCR) from a photo of the Nutrition Facts label. Reading errors are possible; check the physical label before relying on them.`}</p>
          <p>The label is not linked to a specific offer or price.</p>
        </section>
      ) : null}

      {label !== undefined && (label.warnings.length > 0 || label.reasons.length > 0 || missing > 0) ? (
        <section aria-labelledby="warn-title">
          <h2 id="warn-title">Warnings</h2>
          <ul class="warning-list">
            {label.reasons.map((r, i) => <li key={`r${i}`}>{labelReasonText(r)}</li>)}
            {label.warnings.map((w, i) => <li key={`w${i}`}>{labelWarningText(w)}</li>)}
            {missing > 0 ? <li>{`${missing} nutrient${missing === 1 ? " is" : "s are"} missing or unreadable on the label. Missing is not the same as zero.`}</li> : null}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="nutrients-title">
        <h2 id="nutrients-title">Nutrients on the label</h2>
        {nutrients.length === 0 ? (
          <p>No label nutrients are available for this product. Values from other databases are not used for ranking.</p>
        ) : (
          <details class="breakdown">
            <summary>{`Show the full nutrient breakdown (${nutrients.length} entries)`}</summary>
            <label class="filter-label" for="nutrient-filter">Find a nutrient</label>
            <input id="nutrient-filter" class="text-input" type="text" spellcheck={false} value={filter}
              onInput={(e) => setFilter((e.currentTarget as HTMLInputElement).value)} />
            <p class="hint" role="status">{`${visible.length} of ${nutrients.length} nutrients shown.`}</p>
            {GROUPS.map((g) => {
              const rows = visible.filter((n) => groupOf(n.key) === g.id);
              if (rows.length === 0) return null;
              return (
                <table key={g.id} class="nutrient-table" data-group={g.id}>
                  <caption>{g.label}</caption>
                  <thead><tr><th scope="col">Nutrient</th><th scope="col">{`Amount${basis !== null ? ` (${basis})` : ""}`}</th><th scope="col">Status</th></tr></thead>
                  <tbody>
                    {rows.map((n, i) => (
                      <tr key={`${n.key}-${i}`} data-key={n.key}>
                        <th scope="row">{nameOf(n)}</th>
                        <td>{nutrientValueText(n)}</td>
                        <td class="muted">{STATUS[n.state] ?? "Not available"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              );
            })}
          </details>
        )}
      </section>
    </div>
  );
}
