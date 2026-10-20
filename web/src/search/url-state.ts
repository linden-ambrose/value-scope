// /search URL state: q, num, den, dir, view, page and filters (f.*). Shareable and round-trippable; invalid values are
// dropped (never guessed). Defaults are omitted from the URL so links stay short.
export const PAGE_SIZE = 24;
export const FETCH_LIMIT = 100; // E1 per-section max; "Load more" reveals PAGE_SIZE at a time from these
export const MAX_PAGE = Math.ceil(FETCH_LIMIT / PAGE_SIZE);

export type Dir = "higher" | "lower";
export type View = "cards" | "table";
export interface Filters {
  readonly nmin: number | null; readonly nmax: number | null; // numerator amount thresholds (E1 operand amounts)
  readonly dmin: number | null; readonly dmax: number | null; // denominator amount thresholds
}
export interface SearchUrlState {
  readonly q: string;
  readonly num: string | null;
  readonly den: string | null;
  readonly dir: Dir | null; // null = the API default for the pair
  readonly view: View;
  readonly page: number; // 1..MAX_PAGE
  readonly filters: Filters;
}

export const NO_FILTERS: Filters = { nmin: null, nmax: null, dmin: null, dmax: null };
export const EMPTY_STATE: SearchUrlState = { q: "", num: null, den: null, dir: null, view: "cards", page: 1, filters: NO_FILTERS };
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const FILTER_KEYS = ["nmin", "nmax", "dmin", "dmax"] as const;

function num(raw: string | null): number | null {
  if (raw === null || !/^\d{1,9}(\.\d{1,6})?$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function parseSearchUrl(search: string): SearchUrlState {
  const p = new URLSearchParams(search);
  const key = (k: string): string | null => {
    const v = p.get(k);
    return v !== null && KEY_RE.test(v) && v !== "price" && v !== "net_mass_g" ? v : null;
  };
  const dirRaw = p.get("dir");
  const pageRaw = p.get("page");
  const page = pageRaw !== null && /^[1-9]\d{0,2}$/.test(pageRaw) ? Math.min(MAX_PAGE, Number(pageRaw)) : 1;
  const f: Record<string, number | null> = {};
  for (const k of FILTER_KEYS) f[k] = num(p.get(`f.${k}`));
  const numKey = key("num");
  let denKey = key("den");
  if (numKey !== null && numKey === denKey) denKey = null;
  return {
    q: (p.get("q") ?? "").slice(0, 200),
    num: numKey, den: denKey,
    dir: dirRaw === "higher" || dirRaw === "lower" ? dirRaw : null,
    view: p.get("view") === "table" ? "table" : "cards",
    page,
    filters: f as unknown as Filters,
  };
}

export function serializeSearchUrl(s: SearchUrlState): string {
  const p = new URLSearchParams();
  if (s.q !== "") p.set("q", s.q);
  if (s.num !== null) p.set("num", s.num);
  if (s.den !== null) p.set("den", s.den);
  if (s.dir !== null) p.set("dir", s.dir);
  if (s.view !== "cards") p.set("view", s.view);
  if (s.page > 1) p.set("page", String(s.page));
  for (const k of FILTER_KEYS) {
    const v = s.filters[k];
    if (v !== null) p.set(`f.${k}`, String(v));
  }
  const qs = p.toString();
  return qs === "" ? "/search" : `/search?${qs}`;
}

export const hasFilters = (f: Filters): boolean => FILTER_KEYS.some((k) => f[k] !== null);
export const toApiDirection = (d: Dir): "higher_is_better" | "lower_is_better" => (d === "higher" ? "higher_is_better" : "lower_is_better");
export const fromApiDirection = (d: "higher_is_better" | "lower_is_better"): Dir => (d === "higher_is_better" ? "higher" : "lower");
