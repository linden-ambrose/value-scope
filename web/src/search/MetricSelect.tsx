// Searchable listbox for one operand (ARIA combobox + listbox pattern). The filter only narrows the registry options; it never
// suggests products or queries. Expanded until a value is chosen, then collapses to the choice with a Change button.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { optionText, type NutrientOption, type OptionGroup } from "./options";

export interface MetricSelectProps {
  readonly id: string; // "num" | "den"
  readonly label: string;
  readonly value: string | null;
  readonly groups: readonly OptionGroup[];
  readonly disabledKey: string | null; // the other operand (a ratio needs two different nutrients)
  readonly onChange: (key: string) => void;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function MetricSelect(props: MetricSelectProps) {
  const { id, groups } = props;
  const [open, setOpen] = useState(props.value === null);
  const [filter, setFilter] = useState("");
  const [browseAll, setBrowseAll] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const changeRef = useRef<HTMLButtonElement | null>(null);
  const wantFocus = useRef<"input" | "change" | null>(null);

  useEffect(() => { if (props.value === null) setOpen(true); }, [props.value]);
  useEffect(() => {
    if (wantFocus.current === "input") inputRef.current?.focus();
    if (wantFocus.current === "change") changeRef.current?.focus();
    wantFocus.current = null;
  }, [open]);

  const visible = useMemo(() => {
    const f = norm(filter);
    if (f !== "") {
      const all = groups.find((g) => g.id === "all")?.options ?? [];
      const hits = all.filter((o) => norm(`${o.label} ${o.key}`).includes(f));
      return [{ id: "all" as const, label: `Matching "${filter.trim()}"`, options: hits }];
    }
    const top = groups.filter((g) => g.id !== "all");
    return browseAll || top.length === 0 ? groups.filter((g) => g.id === "all") : top;
  }, [filter, groups, browseAll]);
  const flat = useMemo(() => visible.flatMap((g) => g.options.map((o) => ({ g: g.id, o }))), [visible]);
  useEffect(() => { setActive(0); }, [filter, browseAll]);

  const current = groups.find((g) => g.id === "all")?.options.find((o) => o.key === props.value) ?? null;
  const listId = `${id}-listbox`;
  const optId = (i: number) => `${id}-opt-${i}`;
  const pick = (o: NutrientOption): void => {
    if (o.key === props.disabledKey) return;
    wantFocus.current = "change";
    setOpen(false);
    setFilter("");
    props.onChange(o.key);
  };

  if (!open && current !== null) {
    return (
      <div class="metric-select metric-select-closed">
        <span class="metric-select-label" id={`${id}-label`}>{props.label}</span>
        <div class="metric-select-value">
          <strong>{optionText(current)}</strong>
          <button
            type="button" class="btn btn-quiet" ref={changeRef} aria-describedby={`${id}-label`}
            onClick={() => { wantFocus.current = "input"; setOpen(true); }}
          >
            Change
          </button>
        </div>
      </div>
    );
  }

  const activeIdx = Math.min(active, Math.max(0, flat.length - 1));
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(flat.length - 1, a + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === "Home") { e.preventDefault(); setActive(0); }
    else if (e.key === "End") { e.preventDefault(); setActive(Math.max(0, flat.length - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); const hit = flat[activeIdx]; if (hit !== undefined) pick(hit.o); }
    else if (e.key === "Escape" && current !== null) { e.preventDefault(); wantFocus.current = "change"; setOpen(false); setFilter(""); }
  };

  let n = -1;
  return (
    <div class="metric-select metric-select-open">
      <label class="metric-select-label" for={`${id}-filter`}>{props.label}</label>
      <input
        id={`${id}-filter`} ref={inputRef} class="metric-filter" type="text" spellcheck={false} autoComplete="off"
        role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls={listId}
        aria-activedescendant={flat.length > 0 ? optId(activeIdx) : undefined}
        aria-describedby={`${id}-hint`}
        placeholder="Filter nutrients"
        value={filter}
        onInput={(e) => setFilter((e.currentTarget as HTMLInputElement).value)}
        onKeyDown={onKey}
      />
      <p id={`${id}-hint`} class="hint">Type to filter the list, then choose with the arrow keys and Enter, or click.</p>
      <div class="metric-listbox" id={listId} role="listbox" aria-label={props.label}>
        {visible.map((g) => (
          <div role="group" key={g.id} aria-labelledby={`${id}-grp-${g.id}`}>
            <div class="metric-group-label" id={`${id}-grp-${g.id}`} role="presentation">{g.label}</div>
            {g.options.length === 0 ? <div class="metric-empty" role="presentation">No nutrient matches.</div> : null}
            {g.options.map((o) => {
              n += 1;
              const i = n;
              const disabled = o.key === props.disabledKey;
              return (
                <div
                  key={`${g.id}-${o.key}`} id={optId(i)} role="option"
                  class={`metric-option${i === activeIdx ? " is-active" : ""}${o.key === props.value ? " is-selected" : ""}`}
                  aria-selected={o.key === props.value ? "true" : "false"}
                  aria-disabled={disabled ? "true" : undefined}
                  data-key={o.key}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o)}
                >
                  <span>{optionText(o)}</span>
                  {o.products !== null ? <span class="muted">{` ${o.products} with label data`}</span> : null}
                  {disabled ? <span class="muted"> (used as the other part)</span> : null}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div class="metric-select-actions">
        {filter === "" ? (
          <button type="button" class="btn btn-quiet" aria-pressed={browseAll ? "true" : "false"} onClick={() => setBrowseAll((b) => !b)}>
            {browseAll ? "Show suggested nutrients" : "Browse all nutrients"}
          </button>
        ) : null}
        {current !== null ? (
          <button type="button" class="btn btn-quiet" onClick={() => { wantFocus.current = "change"; setOpen(false); setFilter(""); }}>
            Keep {current.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}
