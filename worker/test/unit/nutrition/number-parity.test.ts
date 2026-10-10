// Parity of the TS number parsers against outputs GENERATED from the Python prototype
// (scripts/nutrition_cache_enricher.py NutritionEnricher._float, scripts/rank_protein_per_dollar.py parse_number / extract_price).
// Every case x target either matches Python exactly or is listed in `expectedDifferences` with the TS value asserted.
// An unlisted difference fails (prototype behaviour is not silently normative); a listed difference that no longer differs fails too.
//
// How the fixture was generated (reproducible, offline; the generator is not committed):
//   A throwaway Python script (run as `python3 -I` from the repo root, never touching .cache/ or .env) loaded
//   scripts/nutrition_cache_enricher.py and scripts/rank_protein_per_dollar.py via importlib.util.spec_from_file_location
//   (registering each module in sys.modules first), with the missing third-party imports stubbed in-process:
//   `dotenv` (load_dotenv no-op) and `httpx` (MagicMock via a sys.meta_path finder). No network calls were made.
//   Functions called per input: NutritionEnricher._float(x), parse_number(x), extract_price({"final_price": x}).
//   Outputs are stored as number / null (None) / "nan" / "inf" / "exception:<Type>"; inputs are tagged (str/num/bool/null/nan/inf).
//   `expectedDifferences` was then derived by running these TS parsers over the same inputs; `reason` carries the TS reason code.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CurrencyCode } from "@valuescope/contracts";
import { parseAmount, parsePriceMinor, US_HINT } from "../../../src/domain/number";

type Encoded =
  | { t: "str"; v: string }
  | { t: "num"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "null" | "nan" | "inf" | "-inf" };
/** Python output: number, null (None), "nan"/"inf"/"-inf", or "exception:<Type>". */
type PyOut = number | null | string;
type Target = "float" | "parseNumber" | "price";
interface Case {
  id: number;
  group: string;
  input: Encoded;
  float: PyOut;
  parseNumber: PyOut;
  price: PyOut;
}
interface Diff {
  id: number;
  target: Target;
  python: PyOut;
  ts: number | null;
  reason: string;
}
interface Golden {
  generatedFrom: string[];
  cases: Case[];
  expectedDifferences: Diff[];
}

const golden = JSON.parse(readFileSync("test/fixtures/nutrition/number-parity-golden.json", "utf8")) as Golden;
const USD = "USD" as CurrencyCode;

function decode(e: Encoded): unknown {
  switch (e.t) {
    case "str":
    case "num":
    case "bool":
      return e.v;
    case "null":
      return null;
    case "nan":
      return Number.NaN;
    case "inf":
      return Number.POSITIVE_INFINITY;
    case "-inf":
      return Number.NEGATIVE_INFINITY;
  }
}

/** TS result as a number (major units for float/parseNumber, minor units for price) or null when rejected. */
function tsValue(c: Case, target: Target): number | null {
  const input = decode(c.input);
  if (target === "price") {
    const r = parsePriceMinor(input, USD, US_HINT);
    return r.ok ? r.amountMinor : null;
  }
  const r = parseAmount(input, US_HINT);
  return r.ok ? r.value : null;
}

/** Python value in the TS comparison domain (price: float major units -> minor units). */
function pyComparable(py: PyOut, target: Target): PyOut {
  if (target === "price" && typeof py === "number") return Math.round(py * 100);
  return py;
}

const same = (a: number | null, b: PyOut): boolean => (a === null || typeof a === "number") && (a === b || (a === 0 && b === 0));
const TARGETS: Target[] = ["float", "parseNumber", "price"];
// Price is only compared for inputs where a price reading is meaningful.
const PRICE_GROUPS = new Set(["plain", "us_grouping", "eu_decimal", "eu_grouping", "signs", "currency", "numbers", "huge", "price_text", "dots", "whitespace"]);
const key = (id: number, t: Target): string => `${id}:${t}`;
const listed = new Map(golden.expectedDifferences.map((d) => [key(d.id, d.target), d]));

describe("number parity with the Python prototype (generated goldens)", () => {
  it("fixture is well formed and large enough", () => {
    expect(golden.cases.length).toBeGreaterThanOrEqual(120);
    expect(new Set(golden.cases.map((c) => c.id)).size).toBe(golden.cases.length);
    for (const d of golden.expectedDifferences) expect(d.reason.length).toBeGreaterThan(5);
    expect(listed.size).toBe(golden.expectedDifferences.length);
  });

  it("every case matches Python or is a listed difference with the asserted TS value", () => {
    const unlisted: string[] = [];
    const wrongTs: string[] = [];
    const stale: string[] = [];
    const seen = new Set<string>();
    for (const c of golden.cases) {
      for (const target of TARGETS) {
        if (target === "price" && !PRICE_GROUPS.has(c.group)) continue;
        const py = pyComparable(c[target], target);
        const ts = tsValue(c, target);
        const k = key(c.id, target);
        const d = listed.get(k);
        const label = `${k} ${JSON.stringify(c.input)} py=${JSON.stringify(py)} ts=${JSON.stringify(ts)}`;
        if (same(ts, py)) {
          if (d) stale.push(label);
          continue;
        }
        seen.add(k);
        if (!d) {
          unlisted.push(label);
          continue;
        }
        if (d.python !== c[target]) wrongTs.push(`${label} fixture python=${JSON.stringify(d.python)}`);
        if (d.ts !== ts) wrongTs.push(`${label} fixture ts=${JSON.stringify(d.ts)}`);
      }
    }
    const orphan = [...listed.keys()].filter((k) => !seen.has(k) && !stale.some((s) => s.startsWith(k + " ")));
    expect({ unlisted, wrongTs, stale, orphan }).toEqual({ unlisted: [], wrongTs: [], stale: [], orphan: [] });
  });
});
