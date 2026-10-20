// E1 results. Every number shown here comes from GET /api/searches/{id}/metrics: rank, value and operand amounts are
// rendered as returned (filters and table sorting only hide or reorder rows; no ratio is computed in the browser).
// Unrankable items never get a rank, a value or a ranked position.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MetricItemResult, MetricOperandView, MetricRankingResponse, SearchNutrientsResponse } from "@valuescope/contracts";
import { Link } from "../site/router";
import { ProductImage } from "../site/ProductImage";
import { COMPARE_MAX, type CompareState } from "../compare/store";
import { basisText, emptyReasonText, formatMetricNumber, metricNoticeText, metricReasonText, operandAmountText, operandProvenance } from "../lib";
import { PAGE_SIZE, hasFilters, type Dir, type Filters, type View } from "./url-state";

export type Labels = ReadonlyMap<string, { readonly label: string; readonly unit: string }>;

export interface ResultsProps {
  readonly body: MetricRankingResponse;
  readonly labels: Labels;
  readonly view: View;
  readonly page: number;
  readonly filters: Filters;
  readonly dir: Dir;
  readonly availability: SearchNutrientsResponse | null;
  readonly compare: CompareState;
  readonly searchId: string;
  readonly onToggleCompare: (item: MetricItemResult) => void;
  readonly onLoadMore: () => void;
  readonly onDir: (d: Dir) => void;
  readonly onClearFilters: () => void;
}

const op = (it: MetricItemResult, role: "numerator" | "denominator"): MetricOperandView | undefined =>
  it.operands.find((o) => o.role === role);
const labelOf = (labels: Labels, key: string): string => labels.get(key)?.label ?? key.replace(/_/g, " ");
export const productHref = (id: string): string => `/product/${encodeURIComponent(id)}`;

function inRange(v: number | null | undefined, min: number | null, max: number | null): boolean {
  if (min === null && max === null) return true;
  if (typeof v !== "number") return false; // a missing amount never passes a threshold
  return (min === null || v >= min) && (max === null || v <= max);
}

/** Display filter only: thresholds on the operand amounts E1 returned. */
export function applyFilters(items: readonly MetricItemResult[], f: Filters): MetricItemResult[] {
  return items.filter((it) => inRange(op(it, "numerator")?.amount, f.nmin, f.nmax) && inRange(op(it, "denominator")?.amount, f.dmin, f.dmax));
}

/** Aggregate E1 reason codes across the unrankable items returned. */
export function reasonCounts(items: readonly MetricItemResult[]): { code: string; count: number }[] {
  const m = new Map<string, number>();
  for (const it of items) for (const code of new Set(it.reasons.map((r) => r.code))) m.set(code, (m.get(code) ?? 0) + 1);
  return [...m].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

function CompareBox(props: { item: MetricItemResult; compare: CompareState; searchId: string; onToggle: () => void }) {
  const sameSearch = props.compare.searchId === props.searchId;
  const checked = sameSearch && props.compare.items.some((i) => i.productId === props.item.productId);
  const full = sameSearch && props.compare.items.length >= COMPARE_MAX && !checked;
  const id = `cmp-${props.item.productId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  return (
    <label class={`compare-box${full ? " is-disabled" : ""}`} for={id}>
      <input id={id} type="checkbox" checked={checked} disabled={full} onChange={props.onToggle}
        aria-describedby={full ? "compare-limit-note" : undefined} />
      <span>Compare<span class="sr-only">{` ${props.item.product.title ?? "this product"}`}</span></span>
    </label>
  );
}

function OperandLines({ item, labels }: { item: MetricItemResult; labels: Labels }) {
  return (
    <ul class="operand-lines">
      {item.operands.map((o) => (
        <li key={o.role}>
          <span>{operandAmountText(o, labelOf(labels, o.key))}</span>
          <span class="provenance">{operandProvenance(o)}</span>
        </li>
      ))}
    </ul>
  );
}

function Card(props: { item: MetricItemResult; body: MetricRankingResponse; labels: Labels } & Pick<ResultsProps, "compare" | "searchId" | "onToggleCompare">) {
  const { item, body } = props;
  const p = item.product;
  return (
    <li class="result-card" data-product-id={item.productId}>
      <ProductImage url={p.imageUrl} class="card-img" />
      <div class="card-body">
        <div class="card-top">
          <span class="rank-badge" aria-label={`Rank ${item.rank ?? ""}`}>{`#${item.rank ?? ""}`}</span>
          <CompareBox item={item} compare={props.compare} searchId={props.searchId} onToggle={() => props.onToggleCompare(item)} />
        </div>
        <h3 class="card-title"><Link href={productHref(item.productId)}>{p.title ?? "Untitled product"}</Link></h3>
        {p.brand !== null ? <p class="card-brand muted">{p.brand}</p> : null}
        <p class="card-ratio-label">{body.metric.label}</p>
        <p class="card-value">
          <span class="value-number">{item.value !== null ? formatMetricNumber(item.value) : "not available"}</span>
          <span class="value-unit">{` ${item.unit}`}</span>
        </p>
        <OperandLines item={item} labels={props.labels} />
      </div>
    </li>
  );
}

type SortKey = "rank" | "name" | "num" | "den";

function Table(props: { items: readonly MetricItemResult[]; body: MetricRankingResponse; labels: Labels; dir: Dir; onDir: (d: Dir) => void }
  & Pick<ResultsProps, "compare" | "searchId" | "onToggleCompare">) {
  const [sort, setSort] = useState<{ key: SortKey; asc: boolean }>({ key: "rank", asc: true });
  const { body, labels } = props;
  const rows = useMemo(() => {
    if (sort.key === "rank") return [...props.items];
    const val = (it: MetricItemResult): string | number | null =>
      sort.key === "name" ? (it.product.title ?? "").toLowerCase() : op(it, sort.key === "num" ? "numerator" : "denominator")?.amount ?? null;
    return [...props.items].sort((a, b) => {
      const x = val(a), y = val(b);
      if (x === null && y === null) return 0;
      if (x === null) return 1; // missing amounts always last
      if (y === null) return -1;
      const c = typeof x === "string" ? x.localeCompare(String(y)) : x - (y as number);
      return sort.asc ? c : -c;
    });
  }, [props.items, sort]);
  const ariaSort = (k: SortKey): "ascending" | "descending" | "none" =>
    sort.key !== k ? "none" : k === "rank" ? "ascending" : sort.asc ? "ascending" : "descending";
  const clickSort = (k: SortKey) => setSort((s) => (s.key === k ? { key: k, asc: !s.asc } : { key: k, asc: true }));
  const numLabel = labelOf(labels, body.metric.numerator);
  const denLabel = labelOf(labels, body.metric.denominator);
  return (
    <div class="table-wrap" role="region" aria-labelledby="results-table-caption" tabIndex={0}>
      <table class="results-table">
        <caption id="results-table-caption">{`${body.metric.label}, ${props.dir === "higher" ? "highest" : "lowest"} first`}</caption>
        <thead>
          <tr>
            <th scope="col" aria-sort={ariaSort("rank")}>
              <button type="button" class="th-btn" onClick={() => { setSort({ key: "rank", asc: true }); if (sort.key === "rank") props.onDir(props.dir === "higher" ? "lower" : "higher"); }}>
                Rank and value <span aria-hidden="true">{props.dir === "higher" ? "↓" : "↑"}</span>
                <span class="sr-only">{sort.key === "rank" ? ", activate to reverse the order" : ", activate to sort by rank"}</span>
              </button>
            </th>
            <th scope="col" aria-sort={ariaSort("name")}><button type="button" class="th-btn" onClick={() => clickSort("name")}>Product</button></th>
            <th scope="col" aria-sort={ariaSort("num")}><button type="button" class="th-btn" onClick={() => clickSort("num")}>{numLabel}</button></th>
            <th scope="col" aria-sort={ariaSort("den")}><button type="button" class="th-btn" onClick={() => clickSort("den")}>{denLabel}</button></th>
            <th scope="col">Source</th>
            <th scope="col">Compare</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((it) => {
            const n = op(it, "numerator");
            const d = op(it, "denominator");
            const amt = (o: MetricOperandView | undefined) => (o === undefined || o.amount === null ? "not available"
              : `${formatMetricNumber(o.amount)} ${o.unit}${basisText(o.basis) !== null ? ` ${basisText(o.basis)}` : ""}`);
            return (
              <tr key={it.productId} data-product-id={it.productId}>
                <td>
                  <span class="rank-badge">{`#${it.rank ?? ""}`}</span>{" "}
                  <strong>{it.value !== null ? formatMetricNumber(it.value) : "not available"}</strong> <span class="muted">{it.unit}</span>
                </td>
                <th scope="row" class="product-cell">
                  <ProductImage url={it.product.imageUrl} class="thumb" />
                  <span>
                    <Link href={productHref(it.productId)}>{it.product.title ?? "Untitled product"}</Link>
                    {it.product.brand !== null ? <span class="muted block">{it.product.brand}</span> : null}
                  </span>
                </th>
                <td>{amt(n)}</td>
                <td>{amt(d)}</td>
                <td class="muted">{n !== undefined ? operandProvenance(n) : ""}</td>
                <td><CompareBox item={it} compare={props.compare} searchId={props.searchId} onToggle={() => props.onToggleCompare(it)} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Unrankable({ body }: { body: MetricRankingResponse }) {
  if (body.unrankable.length === 0) return null;
  return (
    <details class="unrankable">
      <summary>{`${body.counts.unrankable} product${body.counts.unrankable === 1 ? "" : "s"} could not be ranked for this ratio`}</summary>
      <ul class="unrankable-list" aria-label="Products that could not be ranked">
        {body.unrankable.map((it) => (
          <li key={it.productId} data-product-id={it.productId}>
            <Link href={productHref(it.productId)}>{it.product.title ?? "Untitled product"}</Link>
            <span class="muted"> Not ranked: </span>
            <span>{[...new Set(it.reasons.map((r) => r.code))].map(metricReasonText).join(" ")}</span>
          </li>
        ))}
      </ul>
      {body.counts.unrankable > body.unrankable.length ? (
        <p class="hint">{`Showing ${body.unrankable.length} of ${body.counts.unrankable}.`}</p>
      ) : null}
    </details>
  );
}

/** L1: availability (like ranking) covers only the considered products when the search exceeds the cap. */
export function truncatedText(a: SearchNutrientsResponse | null): string | null {
  if (a === null || !a.truncated) return null;
  return `This search has ${a.totalProducts} products. Nutrient availability and rankings are based on the first ${a.consideredProducts} of them only.`;
}

/** Name for use mid-sentence: "Magnesium" -> "magnesium", "Vitamin D" -> "vitamin D", but acronyms ("EPA") stay. */
const inlineName = (label: string): string => (/^[A-Z][a-z]/.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

export function EmptyExplanation(props: { body: MetricRankingResponse; labels: Labels; availability: SearchNutrientsResponse | null }) {
  const { body, availability } = props;
  const counts = reasonCounts(body.unrankable);
  const avail = (availability?.nutrients ?? []).filter((n) => n.products > 0 && props.labels.has(n.key)).slice(0, 12);
  const num = inlineName(labelOf(props.labels, body.metric.numerator));
  const den = inlineName(labelOf(props.labels, body.metric.denominator));
  const partial = body.counts.unrankable > body.unrankable.length;
  const lead = counts.length === 1
    ? `None of the ${plural(body.counts.total, "product", "products")} in this search could be ranked, for this reason:`
    : `None of the ${plural(body.counts.total, "product", "products")} in this search could be ranked. The reasons, with how many products each affects (a product can have more than one):`;
  return (
    <section class="empty-state" aria-labelledby="empty-title">
      <h2 id="empty-title">{`No product could be ranked by ${num} per ${den}`}</h2>
      {body.counts.total === 0 ? (
        <p>This search has no products yet. The public catalog may be empty until authorised product data exists.</p>
      ) : (
        <>
          {counts.length > 0 ? <p>{lead}</p> : <p>{`None of the ${plural(body.counts.total, "product", "products")} in this search could be ranked.`}</p>}
          <ul class="reason-counts">
            {counts.map((c) => (
              <li key={c.code} data-reason={c.code}>
                <strong>{plural(c.count, "product", "products")}</strong>{`: ${emptyReasonText(c.code, num, den)}`}
              </li>
            ))}
          </ul>
          {partial ? <p class="hint">{`Counts cover the ${body.unrankable.length} of ${body.counts.unrankable} unranked products returned.`}</p> : null}
        </>
      )}
      {availability !== null && availability.eligibleProducts === 0 && availability.totalProducts > 0 ? (
        <p>{availability.truncated
          ? `None of the first ${availability.consideredProducts} of ${availability.totalProducts} products in this search has a usable Nutrition Facts label yet, so no nutrient ratio can rank them.`
          : `None of the ${availability.totalProducts} products in this search has a usable Nutrition Facts label yet, so no nutrient ratio can rank them.`}</p>
      ) : null}
      {avail.length > 0 ? (
        <div class="suggest">
          <p>{`Nutrients with label data in this search${availability?.truncated ? ` (first ${availability.consideredProducts} products)` : ""} (your selection is unchanged; pick another pair above if you like):`}</p>
          <ul class="chip-list" aria-label="Nutrients available in this search">
            {avail.map((n) => (
              <li key={n.key} class="tag">{`${labelOf(props.labels, n.key)}: ${n.products} product${n.products === 1 ? "" : "s"}`}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

export function Results(props: ResultsProps) {
  const { body } = props;
  const filtered = useMemo(() => applyFilters(body.ranked, props.filters), [body, props.filters]);
  const shown = filtered.slice(0, props.page * PAGE_SIZE);
  const more = filtered.length > shown.length;
  const firstNew = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // After "Load more", move focus to the first newly revealed result.
    if (firstNew.current === null) return;
    const el = listRef.current?.querySelectorAll<HTMLElement>("[data-product-id] a")[firstNew.current];
    firstNew.current = null;
    el?.focus();
  }, [props.page]);

  return (
    <section class="results" aria-labelledby="results-heading">
      <div class="results-head">
        <div>
          <h2 id="results-heading" tabIndex={-1}>{body.metric.label}</h2>
          <p class="muted">{`Unit: ${body.metric.unit}. ${body.counts.ranked} ranked of ${body.counts.total} products.`}</p>
          {truncatedText(props.availability) !== null ? <p class="truncated-note" data-truncated="results">{truncatedText(props.availability)}</p> : null}
        </div>
        <div class="seg" role="group" aria-label="Order">
          <button type="button" class="seg-btn" aria-pressed={props.dir === "higher" ? "true" : "false"} onClick={() => props.onDir("higher")}>Highest first</button>
          <button type="button" class="seg-btn" aria-pressed={props.dir === "lower" ? "true" : "false"} onClick={() => props.onDir("lower")}>Lowest first</button>
        </div>
      </div>
      {body.notices.length > 0 ? (
        <ul class="metric-notices callout" aria-label="Ranking notices">
          {body.notices.map((n, i) => <li key={`${i}-${n.code}`} data-code={n.code}>{metricNoticeText(n.code, n.message)}</li>)}
        </ul>
      ) : null}
      {body.ranked.length > 0 ? (
        <p class="callout callout-quiet">
          Values are read from label images and are unverified. They use each label's own serving basis; nothing is converted.
        </p>
      ) : null}
      {body.ranked.length === 0 ? <EmptyExplanation body={body} labels={props.labels} availability={props.availability} /> : null}
      {body.ranked.length > 0 && filtered.length === 0 ? (
        <div class="empty-state">
          <h2>No ranked product matches your filters</h2>
          <p>{`${body.ranked.length} products are ranked, but none is inside the amount ranges you applied.`}</p>
          <button type="button" class="btn" onClick={props.onClearFilters}>Clear filters</button>
        </div>
      ) : null}
      {shown.length > 0 ? (
        <div ref={listRef}>
          {hasFilters(props.filters) ? <p class="hint">{`Filters applied: showing ${filtered.length} of ${body.ranked.length} ranked products. Ranks are unchanged.`}</p> : null}
          <p id="compare-limit-note" class="sr-only">{`You can compare up to ${COMPARE_MAX} products.`}</p>
          {props.view === "table" ? (
            <Table items={shown} body={body} labels={props.labels} dir={props.dir} onDir={props.onDir}
              compare={props.compare} searchId={props.searchId} onToggleCompare={props.onToggleCompare} />
          ) : (
            <ol class="card-grid" aria-label="Ranked products">
              {shown.map((it) => (
                <Card key={it.productId} item={it} body={body} labels={props.labels}
                  compare={props.compare} searchId={props.searchId} onToggleCompare={props.onToggleCompare} />
              ))}
            </ol>
          )}
          <p class="hint" aria-live="polite">{`Showing ${shown.length} of ${filtered.length}${body.counts.ranked > body.ranked.length ? ` (the first ${body.ranked.length} of ${body.counts.ranked} ranked products were fetched)` : ""}.`}</p>
          {more ? (
            <button type="button" class="btn btn-wide" onClick={() => { firstNew.current = shown.length; props.onLoadMore(); }}>
              Load more results
            </button>
          ) : null}
        </div>
      ) : null}
      <Unrankable body={body} />
    </section>
  );
}
