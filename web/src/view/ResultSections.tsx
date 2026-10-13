import { useEffect, useRef, useState } from "preact/hooks";
import type { AnyRankedItem, RankedSearchResult } from "@valuescope/contracts";
import type { ApiClient } from "../types";
import { ItemCard } from "./ItemCard";

type SectionKey = "ranked" | "rankedUnverified" | "unrankable";
const PAGE_LIMIT = 25;
const FIRST_FETCH_LIMIT = 100;

export function mergeByProductId<T extends { productId: string }>(base: readonly T[], extra: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of [...base, ...extra]) {
    if (seen.has(it.productId)) continue;
    seen.add(it.productId);
    out.push(it);
  }
  return out;
}

/** Changes exactly when the materialised list changes; excludes volatile fields (counts, freshness, asOf). */
export function resultIdentity(r: { searchId: string; sourceSearchId: string; rankingVersion: string; computedAt: string }): string {
  return `${r.searchId}|${r.sourceSearchId}|${r.rankingVersion}|${r.computedAt}`;
}

interface Loaded {
  readonly id: string;
  readonly extra: readonly AnyRankedItem[];
  readonly cursor: string | null | undefined;
}

interface SectionProps {
  readonly identity: string;
  readonly section: SectionKey;
  readonly title: string;
  readonly intro: string;
  readonly empty: string;
  readonly base: readonly AnyRankedItem[];
  readonly count: number;
  readonly searchId: string;
  readonly client: ApiClient;
  readonly nowMs: number;
}

function Section(p: SectionProps) {
  // Extras/cursor are tagged with the identity they were loaded for; other tags are ignored at render time.
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadingFor, setLoadingFor] = useState<string | null>(null);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const [changedFor, setChangedFor] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const identityRef = useRef(p.identity);
  identityRef.current = p.identity;
  const sectionRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  // productId of the first newly loaded item, or "" to focus the section heading; null = nothing pending.
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  useEffect(() => {
    if (focusTarget === null) return;
    const el = focusTarget === ""
      ? headingRef.current
      : [...(sectionRef.current?.querySelectorAll("[data-product-id]") ?? [])].find((e) => e.getAttribute("data-product-id") === focusTarget);
    (el as HTMLElement | null | undefined)?.focus();
    setFocusTarget(null);
  }, [focusTarget]);
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    return undefined;
  }, [p.identity]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const cur = loaded !== null && loaded.id === p.identity ? loaded : null;
  const extra = cur?.extra ?? [];
  // undefined: unknown (use counts); null: exhausted; string: server cursor
  const cursor = cur === null ? undefined : cur.cursor;
  const loading = loadingFor === p.identity;
  const failed = failedFor === p.identity;
  const changed = changedFor === p.identity;

  const items = mergeByProductId(p.base, extra);
  const more = cursor === undefined ? p.count > items.length : cursor !== null;

  async function loadMore() {
    if (loading) return;
    const requested = p.identity;
    setLoadingFor(requested);
    setFailedFor(null);
    setChangedFor(null);
    const ctl = new AbortController();
    abortRef.current = ctl;
    const opts = cursor ? { section: p.section, cursor, limit: PAGE_LIMIT } : { section: p.section, limit: FIRST_FETCH_LIMIT };
    const out = await p.client.getSearch(p.searchId, opts, ctl.signal);
    if (ctl.signal.aborted || identityRef.current !== requested) return;
    setLoadingFor(null);
    if (out.kind === "ok" || out.kind === "not_modified") {
      const res = out.body.results;
      if (res !== undefined && res !== null && resultIdentity(res) !== requested) {
        setChangedFor(requested);
        return;
      }
      const got: readonly AnyRankedItem[] = res?.[p.section] ?? [];
      const known = new Set(items.map((i) => i.productId));
      const fresh = got.find((i) => !known.has(i.productId));
      setLoaded((prev) => ({
        id: requested,
        extra: mergeByProductId(prev !== null && prev.id === requested ? prev.extra : [], got),
        cursor: out.body.nextCursor ?? null,
      }));
      setFocusTarget(fresh?.productId ?? "");
    } else {
      setFailedFor(requested);
    }
  }

  return (
    <section class={`results-section section-${p.section}`} aria-labelledby={`h-${p.section}`} ref={sectionRef}>
      <h2 id={`h-${p.section}`} tabIndex={-1} ref={headingRef}>
        {p.title} <span class="muted">({items.length} of {p.count})</span>
      </h2>
      <p class="section-intro">{p.intro}</p>
      {items.length === 0 ? (
        <p class="empty">{p.empty}</p>
      ) : (
        <ul class="item-list">
          {items.map((it) => (
            <li key={it.productId}>
              <ItemCard item={it} nowMs={p.nowMs} />
            </li>
          ))}
        </ul>
      )}
      {more ? (
        <p>
          <button
            type="button" class="btn" onClick={() => void loadMore()} aria-disabled={loading ? "true" : "false"}
          >
            {loading ? "Loading..." : "Show more"}
            <span class="sr-only"> results in {p.title}</span>
          </button>
        </p>
      ) : null}
      {failed ? <p role="alert" class="inline-error">Could not load more results. Please try again.</p> : null}
      {changed ? <p role="status" class="muted">The list changed; showing the latest.</p> : null}
    </section>
  );
}

export function ResultSections(props: {
  readonly results: RankedSearchResult;
  readonly client: ApiClient;
  readonly nowMs: number;
  readonly headingRef: { current: HTMLHeadingElement | null };
}) {
  const { results: r, client, nowMs } = props;
  const shared = { searchId: r.searchId, identity: resultIdentity(r), client, nowMs };
  return (
    <div class="results">
      <h2 class="results-heading" tabIndex={-1} ref={props.headingRef}>
        Results ({r.counts.total} products)
      </h2>
      <Section
        {...shared} section="ranked" title="Ranked (verified comparison)" base={r.ranked} count={r.counts.ranked}
        intro="Ordered by protein per unit of currency (per dollar for USD listings). Inputs are checked, so these can be compared with each other."
        empty="No products qualified for the verified ranking."
      />
      <Section
        {...shared} section="rankedUnverified" title="Estimated (unverified inputs)" base={r.rankedUnverified}
        count={r.counts.rankedUnverified}
        intro="Estimates only. These products use inputs that are not fully verified, so they are not comparable to the verified ranking above. Their order is separate."
        empty="No estimated products."
      />
      <Section
        {...shared} section="unrankable" title="Not rankable" base={r.unrankable} count={r.counts.unrankable}
        intro="These products could not be ranked. The reason is listed for each."
        empty="No unrankable products."
      />
    </div>
  );
}
