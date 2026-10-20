import { useState } from "preact/hooks";
import { Logo } from "../brand/Logo";
import { Link, useRouter } from "../site/router";
import { normalizeQuery, QUERY_MAX, QUERY_MIN } from "../state/search-machine";
import { serializeSearchUrl, EMPTY_STATE } from "../search/url-state";
import { DraftStatus } from "../site/editorial";

/** Example ratios: any two registry nutrients. They set the metric only; the user still submits a search. */
export const EXAMPLE_RATIOS: readonly { readonly num: string; readonly den: string; readonly label: string }[] = [
  { num: "magnesium", den: "sodium", label: "Magnesium per sodium" },
  { num: "vitamin_d", den: "calcium", label: "Vitamin D per calcium" },
  { num: "epa", den: "dha", label: "EPA per DHA" },
  { num: "protein", den: "energy", label: "Protein per calorie" },
];

export function HomePage() {
  const { navigate } = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div class="home">
      <section class="hero" aria-labelledby="home-title">
        <Logo size="lg" />
        <h1 id="home-title" class="hero-title" tabIndex={-1}>See which products give you more of the nutrients you care about</h1>
        <p class="hero-sub">Choose any two nutrients and ValueScope ranks products by that ratio, using values read from their Nutrition Facts labels. Every value shows where it came from.</p>
        <form
          class="hero-search" role="search" noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const n = normalizeQuery(value);
            if (!n.ok) { setError(n.reason === "too_short" ? `Enter at least ${QUERY_MIN} characters.` : `Enter at most ${QUERY_MAX} characters.`); return; }
            navigate(serializeSearchUrl({ ...EMPTY_STATE, q: n.query }));
          }}
        >
          <label for="home-query" class="sr-only">Search for a product type</label>
          <input id="home-query" name="query" type="search" autoComplete="off" placeholder="Search a product type, e.g. magnesium supplement"
            value={value} aria-invalid={error !== null ? "true" : "false"} aria-describedby={error !== null ? "home-query-error" : undefined}
            onInput={(e) => { setValue((e.currentTarget as HTMLInputElement).value); setError(null); }} />
          <button type="submit" class="btn btn-primary">Search</button>
          {error !== null ? <p id="home-query-error" class="field-error" role="alert">{error}</p> : null}
        </form>
      </section>

      <section class="examples" aria-labelledby="examples-title">
        <h2 id="examples-title">Example ratios</h2>
        <ul class="chip-list">
          {EXAMPLE_RATIOS.map((r) => (
            <li key={r.label}><Link class="chip" href={serializeSearchUrl({ ...EMPTY_STATE, num: r.num, den: r.den })}>{r.label}</Link></li>
          ))}
        </ul>
        <p class="hint">Any pair of tracked nutrients works. Price ratios are not available yet.</p>
      </section>

      <section class="how" aria-labelledby="how-title">
        <h2 id="how-title">How it works</h2>
        <ol class="steps">
          <li><span class="step-num" aria-hidden="true">1</span><div><h3>Search</h3><p>Type a product type and press Search. We look up matching products.</p></div></li>
          <li><span class="step-num" aria-hidden="true">2</span><div><h3>Pick two nutrients</h3><p>Choose a top and a bottom nutrient, for example magnesium per sodium.</p></div></li>
          <li><span class="step-num" aria-hidden="true">3</span><div><h3>Read the ranking honestly</h3><p>Only products with a readable label are ranked. Values are unverified label readings, and everything that could not be ranked says why.</p></div></li>
        </ol>
        <p class="muted">The public catalog may be empty until authorised product data exists. <Link href="/methodology">Read the methodology</Link> or <Link href="/learn">browse the Learn guides</Link>.</p>
        <DraftStatus updated="2026-10-20" label="Site copy: editorial draft, pending owner review" />
      </section>
    </div>
  );
}
