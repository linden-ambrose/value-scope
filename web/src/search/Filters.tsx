// Filters: nothing changes until Apply. A collapsible full-width panel above the results on desktop (collapsed by default);
// a drawer (modal dialog) on mobile. Thresholds act on the
// operand amounts E1 returned (display only). Unsupported filters are shown disabled with an honest note.
import { useEffect, useRef, useState } from "preact/hooks";
import { NO_FILTERS, type Filters } from "./url-state";

export interface FiltersPanelProps {
  readonly applied: Filters;
  readonly numLabel: string | null; // e.g. "Magnesium (mg)"; null when no metric is chosen
  readonly denLabel: string | null;
  readonly onApply: (f: Filters) => void;
  readonly open: boolean;
  readonly mobile: boolean; // drawer (modal) on small screens, inline panel otherwise
  readonly onClose: () => void;
}

/** Number of applied thresholds (shown on the toggle button). */
export function appliedFilterCount(f: Filters): number {
  return (["nmin", "nmax", "dmin", "dmax"] as const).filter((k) => f[k] !== null).length;
}

type Draft = Record<keyof Filters, string>;
const toDraft = (f: Filters): Draft => ({
  nmin: f.nmin === null ? "" : String(f.nmin), nmax: f.nmax === null ? "" : String(f.nmax),
  dmin: f.dmin === null ? "" : String(f.dmin), dmax: f.dmax === null ? "" : String(f.dmax),
});
const parse = (s: string): number | null | "bad" => {
  const t = s.trim();
  if (t === "") return null;
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(t)) return "bad";
  return Number(t);
};

export function FiltersPanel(props: FiltersPanelProps) {
  const [draft, setDraft] = useState<Draft>(toDraft(props.applied));
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLElement | null>(null);
  const appliedKey = JSON.stringify(props.applied);
  useEffect(() => { setDraft(toDraft(props.applied)); setError(null); }, [appliedKey]);
  useEffect(() => {
    if (!props.open) return;
    ref.current?.querySelector<HTMLElement>("input:not([disabled]), button")?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") props.onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [props.open]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(props.applied));
  const set = (k: keyof Filters) => (e: Event) => setDraft({ ...draft, [k]: (e.currentTarget as HTMLInputElement).value });
  const apply = (e: Event) => {
    e.preventDefault();
    const out: Record<string, number | null> = {};
    for (const k of ["nmin", "nmax", "dmin", "dmax"] as const) {
      const v = parse(draft[k]);
      if (v === "bad") { setError("Use plain non-negative numbers, for example 50 or 2.5."); return; }
      out[k] = v;
    }
    const f = out as unknown as Filters;
    if ((f.nmin !== null && f.nmax !== null && f.nmin > f.nmax) || (f.dmin !== null && f.dmax !== null && f.dmin > f.dmax)) {
      setError("A minimum cannot be larger than its maximum.");
      return;
    }
    setError(null);
    props.onApply(f);
    if (props.mobile) props.onClose();
  };
  const range = (label: string | null, lo: keyof Filters, hi: keyof Filters, role: string) => (
    <fieldset class="filter-group" disabled={label === null}>
      <legend>{label === null ? `${role} amount` : `${role}: ${label}`}</legend>
      {label === null ? <p class="hint">Choose a ratio first.</p> : null}
      <div class="range-row">
        <label for={`f-${lo}`}>Min<input id={`f-${lo}`} type="text" inputMode="decimal" value={draft[lo]} onInput={set(lo)} /></label>
        <label for={`f-${hi}`}>Max<input id={`f-${hi}`} type="text" inputMode="decimal" value={draft[hi]} onInput={set(hi)} /></label>
      </div>
    </fieldset>
  );

  if (!props.open) return null;
  const drawer = props.mobile;
  return (
    <>
      {drawer ? <div class="drawer-backdrop" onClick={props.onClose} aria-hidden="true" /> : null}
      <section
        id="filters-panel"
        ref={ref}
        class={`filters ${drawer ? "filters-drawer" : "filters-inline"}`}
        aria-labelledby="filters-title"
        role={drawer ? "dialog" : "region"}
        aria-modal={drawer ? "true" : undefined}
      >
        <div class="filters-head">
          <h2 id="filters-title">Filters</h2>
          <button type="button" class="btn btn-quiet" onClick={props.onClose}>Close</button>
        </div>
        <form onSubmit={apply} noValidate>
          <p class="hint">Filters hide results outside a range. Ranks and values stay exactly as calculated.</p>
          {range(props.numLabel, "nmin", "nmax", "Top of ratio")}
          {range(props.denLabel, "dmin", "dmax", "Bottom of ratio")}
          <div class="filter-group">
            <p class="filter-title">Label evidence</p>
            <p class="hint">Every ranked product has a Nutrition Facts label read from an image. Those values are unverified.</p>
          </div>
          {[
            ["Product form", "Not yet available: product form is not recorded reliably."],
            ["Dietary attributes", "Not yet available: dietary claims are not checked."],
            ["Price range", "Not yet available: prices are not linked to label data, so price filters and price ratios are off."],
          ].map(([name, note]) => (
            <fieldset key={name} class="filter-group" disabled aria-describedby={`note-${(name as string).replace(/\s/g, "-")}`}>
              <legend>{name}</legend>
              <p class="hint" id={`note-${(name as string).replace(/\s/g, "-")}`}>{note}</p>
            </fieldset>
          ))}
          {error !== null ? <p class="field-error" role="alert">{error}</p> : null}
          <div class="filter-actions">
            <button type="submit" class="btn btn-primary" disabled={!dirty}>Apply filters</button>
            <button type="button" class="btn btn-quiet" onClick={() => { setDraft(toDraft(NO_FILTERS)); }}>Reset</button>
          </div>
          {dirty ? <p class="hint" role="status">Changes are not applied until you press Apply.</p> : null}
        </form>
      </section>
    </>
  );
}
