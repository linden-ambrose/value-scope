// Per-browser recently used nutrients. localStorage only (never sent to a server); every access is try/catch-wrapped so
// private modes, quota errors or corrupt values degrade to "no recents".
const KEY = "valuescope.recentNutrients.v1";
const MAX = 8;
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;

export interface KeyValueStore { getItem(k: string): string | null; setItem(k: string, v: string): void }

function store(s?: KeyValueStore | null): KeyValueStore | null {
  if (s !== undefined) return s;
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readRecentNutrients(s?: KeyValueStore | null): string[] {
  try {
    const raw = store(s)?.getItem(KEY);
    if (raw === null || raw === undefined) return [];
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && KEY_RE.test(x)).slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export function rememberNutrients(keys: readonly string[], s?: KeyValueStore | null): void {
  try {
    const next = [...keys.filter((k) => KEY_RE.test(k)), ...readRecentNutrients(s)];
    const uniq = [...new Set(next)].slice(0, MAX);
    store(s)?.setItem(KEY, JSON.stringify(uniq));
  } catch {
    /* storage unavailable: recents are optional */
  }
}
