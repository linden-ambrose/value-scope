// /compare?search=&ids=&num=&den=&dir=: up to 4 products of ONE search side by side. Ratio values come from E1 for that search;
// nutrients from each product's label view. Basis differences are flagged, never converted.
import { useEffect, useMemo, useState } from "preact/hooks";
import type { GetProductResponse, MetricItemResult, MetricRankingResponse, ProductNutrientView } from "@valuescope/contracts";
import { isProductId, isSearchId } from "../api/client";
import { failureText, useSite } from "../site/context";
import { Link, useRouter } from "../site/router";
import { ProductImage } from "../site/ProductImage";
import { COMPARE_MAX } from "../compare/store";
import { nutrientIndex } from "../search/options";
import { productHref } from "../search/Results";
import { FETCH_LIMIT } from "../search/url-state";
import { GROUPS, groupOf } from "../product/groups";
import { basisText, formatMetricNumber, metricReasonText, nutrientValueText, servingText } from "../lib";

const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

export function parseCompareUrl(search: string) {
  const p = new URLSearchParams(search);
  const sid = p.get("search") ?? "";
  const ids = [...new Set((p.get("ids") ?? "").split(",").filter((x) => x !== "" && isProductId(x)))];
  const k = (x: string | null) => (x !== null && KEY_RE.test(x) && x !== "price" && x !== "net_mass_g" ? x : null);
  const num = k(p.get("num"));
  const den = k(p.get("den"));
  const dir = p.get("dir") === "lower" ? "lower_is_better" as const : p.get("dir") === "higher" ? "higher_is_better" as const : undefined;
  return { searchId: isSearchId(sid) ? sid : null, ids: ids.slice(0, COMPARE_MAX), tooMany: ids.length > COMPARE_MAX, num, den: num === den ? null : den, dir };
}

type ProductLoad = { readonly id: string; readonly body: GetProductResponse | null; readonly error: string | null };

export function ComparePage() {
  const site = useSite();
  const { loc } = useRouter();
  const u = useMemo(() => parseCompareUrl(loc.search), [loc.search]);
  const [allNutrients, setAll] = useState(false);
  const [ranking, setRanking] = useState<MetricRankingResponse | null | "error">(null);
  const [products, setProducts] = useState<readonly ProductLoad[] | null>(null);
  const idx = useMemo(() => nutrientIndex(site.registry.phase === "ready" ? site.registry.registry : null), [site.registry]);

  useEffect(() => {
    setRanking(null);
    if (u.searchId === null || u.num === null || u.den === null || site.client.getMetricRanking === undefined) return;
    const ctl = new AbortController();
    void site.client.getMetricRanking(u.searchId, {
      numerator: u.num, denominator: u.den, limit: FETCH_LIMIT, ...(u.dir !== undefined ? { direction: u.dir } : {}),
    }, ctl.signal).then((o) => {
      if (!ctl.signal.aborted) setRanking(o.kind === "ok" || o.kind === "not_modified" ? o.body : "error");
    });
    return () => ctl.abort();
  }, [u.searchId, u.num, u.den, u.dir]);

  useEffect(() => {
    setProducts(null);
    if (u.searchId === null || u.ids.length === 0) return;
    const ctl = new AbortController();
    void Promise.all(u.ids.map(async (id): Promise<ProductLoad> => {
      const o = await site.client.getProduct(id, ctl.signal);
      return o.kind === "ok" || o.kind === "not_modified" ? { id, body: o.body, error: null } : { id, body: null, error: failureText(o) };
    })).then((r) => { if (!ctl.signal.aborted) setProducts(r); });
    return () => ctl.abort();
  }, [u.searchId, u.ids.join(",")]);

  const head = (
    <>
      <p class="back-link"><Link href={site.lastSearchHref}>Back to results</Link></p>
      <h1 class="page-title" tabIndex={-1}>Compare products</h1>
    </>
  );
  if (u.searchId === null || u.ids.length === 0) {
    return (
      <div class="page">
        {head}
        <p>Nothing to compare yet. On a search results page, tick "Compare" on up to {COMPARE_MAX} products from the same search.</p>
        <p><Link href="/search">Go to search</Link></p>
      </div>
    );
  }

  const inSearch = (id: string): MetricItemResult | null => {
    if (ranking === null || ranking === "error") return null;
    return [...ranking.ranked, ...ranking.unrankable].find((i) => i.productId === id) ?? null;
  };
  const loaded = products ?? [];
  const nameOf = (k: string, n?: ProductNutrientView) => idx.get(k)?.label ?? n?.originalName ?? k.replace(/_/g, " ");
  const bases = loaded.map((p) => {
    const l = p.body?.label;
    if (l === undefined || l.basis === null) return null;
    const s = servingText(l);
    return `${basisText(l.basis) ?? "unknown basis"}${s !== null ? ` (${s})` : ""}`;
  });
  const basisKinds = new Set(loaded.map((p) => p.body?.label?.basis ?? null).filter((b) => b !== null));
  const servings = new Set(bases.filter((b) => b !== null));
  const basisDiffers = basisKinds.size > 1 || servings.size > 1;

  const keys = new Set<string>();
  if (u.num !== null) keys.add(u.num);
  if (u.den !== null) keys.add(u.den);
  if (allNutrients) for (const p of loaded) for (const n of p.body?.label?.nutrients ?? []) keys.add(n.key);
  const orderedKeys = [...keys].sort((a, b) => {
    const ga = GROUPS.findIndex((g) => g.id === groupOf(a));
    const gb = GROUPS.findIndex((g) => g.id === groupOf(b));
    return ga - gb || nameOf(a).localeCompare(nameOf(b));
  });
  const cell = (p: ProductLoad, key: string): string => {
    const n = p.body?.label?.nutrients.find((x) => x.key === key);
    return n === undefined ? "not on the label" : nutrientValueText(n);
  };

  return (
    <div class="page compare-page">
      {head}
      {u.tooMany ? <p class="callout" role="status">{`Only the first ${COMPARE_MAX} products are compared.`}</p> : null}
      <p class="muted">Label values are unverified (read from label images) and shown as printed on each label.</p>
      {basisDiffers ? (
        <p class="callout callout-warn" role="note" data-testid="basis-warning">
          These products use different label bases or serving sizes. Values are shown as printed and are not converted, so compare them with care.
        </p>
      ) : null}
      {ranking === "error" ? <p class="callout callout-error" role="alert">The ratio values could not be loaded for this search.</p> : null}
      {products === null ? <p role="status">Loading products...</p> : (
        <>
          <div class="toolbar">
            <label class="switch">
              <input type="checkbox" checked={allNutrients} onChange={() => setAll((v) => !v)} />
              <span>Show all nutrients</span>
            </label>
          </div>
          <div class="table-wrap" role="region" aria-labelledby="compare-caption" tabIndex={0}>
            <table class="compare-table">
              <caption id="compare-caption">{ranking !== null && ranking !== "error" ? `Comparing by ${ranking.metric.label.toLowerCase()}` : "Comparison"}</caption>
              <thead>
                <tr>
                  <td />
                  {loaded.map((p) => (
                    <th scope="col" key={p.id}>
                      <ProductImage url={p.body?.product.imageUrl ?? null} class="thumb" />
                      <Link href={productHref(p.id)}>{p.body?.product.title ?? "Product unavailable"}</Link>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {u.num !== null && u.den !== null ? (
                  <tr>
                    <th scope="row">{ranking !== null && ranking !== "error" ? ranking.metric.label : "Ratio"}</th>
                    {loaded.map((p) => {
                      const it = inSearch(p.id);
                      if (ranking === null) return <td key={p.id}>Loading...</td>;
                      if (it === null) return <td key={p.id}>Not part of this search</td>;
                      if (it.status !== "ranked" || it.value === null) {
                        return <td key={p.id}>{`Not ranked: ${[...new Set(it.reasons.map((r) => r.code))].map(metricReasonText).join(" ")}`}</td>;
                      }
                      return <td key={p.id}><span class="rank-badge">{`#${it.rank ?? ""}`}</span> <strong>{formatMetricNumber(it.value)}</strong> {it.unit}</td>;
                    })}
                  </tr>
                ) : null}
                <tr>
                  <th scope="row">Label basis</th>
                  {loaded.map((p, i) => <td key={p.id}>{bases[i] ?? "no usable label"}</td>)}
                </tr>
                {orderedKeys.map((k) => (
                  <tr key={k} data-key={k}>
                    <th scope="row">{nameOf(k)}</th>
                    {loaded.map((p) => <td key={p.id}>{p.body === null ? "unavailable" : cell(p, k)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
