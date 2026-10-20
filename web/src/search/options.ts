// Selector options for the numerator/denominator listboxes. Built ONLY from the registry (labels, units) plus the search's
// label-gated availability, the browser's recents and the registry presets. Price and net-mass operands are never offered:
// price metrics are unavailable on the public site and package quantities read from labels are unverified.
import type { MetricRegistryResponse, SearchNutrientsResponse } from "@valuescope/contracts";

export const HIDDEN_OPERANDS: ReadonlySet<string> = new Set(["price", "net_mass_g"]);

export interface NutrientOption { readonly key: string; readonly label: string; readonly unit: string; readonly products: number | null }
export interface OptionGroup { readonly id: "available" | "recent" | "common" | "all"; readonly label: string; readonly options: readonly NutrientOption[] }

export function nutrientIndex(r: MetricRegistryResponse | null): Map<string, { label: string; unit: string }> {
  const m = new Map<string, { label: string; unit: string }>();
  for (const n of r?.nutrients ?? []) if (!HIDDEN_OPERANDS.has(n.key)) m.set(n.key, { label: n.label, unit: n.unit });
  return m;
}

export function optionText(o: Pick<NutrientOption, "label" | "unit">): string {
  return `${o.label} (${o.unit})`;
}

/** Order: available in this search, recently used, registry preset operands; "all" is the full registry (browse all). */
export function buildOptionGroups(
  registry: MetricRegistryResponse | null, availability: SearchNutrientsResponse | null, recents: readonly string[],
): OptionGroup[] {
  const idx = nutrientIndex(registry);
  const counts = new Map<string, number>();
  for (const a of availability?.nutrients ?? []) if (a.products > 0 && idx.has(a.key)) counts.set(a.key, a.products);
  const seen = new Set<string>();
  const opt = (key: string): NutrientOption | null => {
    const n = idx.get(key);
    return n === undefined ? null : { key, label: n.label, unit: n.unit, products: counts.get(key) ?? null };
  };
  const take = (keys: readonly string[]): NutrientOption[] => {
    const out: NutrientOption[] = [];
    for (const k of keys) {
      if (seen.has(k)) continue;
      const o = opt(k);
      if (o === null) continue;
      seen.add(k);
      out.push(o);
    }
    return out;
  };
  const available = take([...counts.keys()]);
  const recent = take(recents);
  const presetKeys = (registry?.presets ?? []).flatMap((p) => [p.numerator, p.denominator]);
  const common = take(presetKeys);
  const all = [...idx.keys()].map(opt).filter((o): o is NutrientOption => o !== null)
    .sort((a, b) => a.label.localeCompare(b.label, "en"));
  const groups: OptionGroup[] = [];
  if (available.length > 0) groups.push({ id: "available", label: "Available in this search", options: available });
  if (recent.length > 0) groups.push({ id: "recent", label: "Recently used", options: recent });
  if (common.length > 0) groups.push({ id: "common", label: "Common ratio nutrients", options: common });
  groups.push({ id: "all", label: "All nutrients", options: all });
  return groups;
}
