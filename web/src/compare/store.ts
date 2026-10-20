// Compare selection: at most COMPARE_MAX products, all from ONE search. A different search clears it.
export const COMPARE_MAX = 4;

export interface CompareItem { readonly productId: string; readonly title: string }
export interface CompareState { readonly searchId: string | null; readonly items: readonly CompareItem[] }
export const EMPTY_COMPARE: CompareState = { searchId: null, items: [] };

export type CompareAction =
  | { readonly type: "toggle"; readonly searchId: string; readonly item: CompareItem }
  | { readonly type: "search_changed"; readonly searchId: string | null }
  | { readonly type: "clear" };

export function compareReduce(s: CompareState, a: CompareAction): CompareState {
  switch (a.type) {
    case "clear": return EMPTY_COMPARE;
    case "search_changed": return a.searchId === s.searchId ? s : { searchId: a.searchId, items: [] };
    case "toggle": {
      // A toggle from another search never mixes products: it starts a fresh selection for that search.
      const base = s.searchId === a.searchId ? s : { searchId: a.searchId, items: [] };
      if (base.items.some((i) => i.productId === a.item.productId)) {
        return { ...base, items: base.items.filter((i) => i.productId !== a.item.productId) };
      }
      if (base.items.length >= COMPARE_MAX) return base;
      return { ...base, items: [...base.items, a.item] };
    }
  }
}

export function compareHref(s: CompareState, metric: { num: string | null; den: string | null; dir: string | null }): string | null {
  if (s.searchId === null || s.items.length === 0) return null;
  const p = new URLSearchParams();
  p.set("search", s.searchId);
  p.set("ids", s.items.map((i) => i.productId).join(","));
  if (metric.num !== null) p.set("num", metric.num);
  if (metric.den !== null) p.set("den", metric.den);
  if (metric.dir !== null) p.set("dir", metric.dir);
  return `/compare?${p.toString()}`;
}
