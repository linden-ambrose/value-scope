import { QUERY_MAX, QUERY_MIN } from "../state/search-machine";

const VALIDATION_TEXT = {
  too_short: `Enter at least ${QUERY_MIN} characters.`,
  too_long: `Enter at most ${QUERY_MAX} characters.`,
} as const;

export function SearchForm(props: {
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly onSubmit: (v: string) => void;
  readonly submitting: boolean;
  readonly validation: "too_short" | "too_long" | null;
}) {
  const invalid = props.validation !== null;
  return (
    <form
      class="search-form"
      role="search"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!props.submitting) props.onSubmit(props.value);
      }}
    >
      <label for="query-input">Search for a product</label>
      <p id="query-hint" class="hint">
        {QUERY_MIN} to {QUERY_MAX} characters, for example "whey protein powder".
      </p>
      <div class="form-row">
        <input
          id="query-input"
          name="query"
          type="search"
          autoComplete="off"
          value={props.value}
          aria-describedby={invalid ? "query-hint query-error" : "query-hint"}
          aria-invalid={invalid ? "true" : "false"}
          onInput={(e) => props.onInput((e.currentTarget as HTMLInputElement).value)}
        />
        <button type="submit" class="btn btn-primary" disabled={props.submitting}>
          {props.submitting ? "Searching..." : "Search"}
        </button>
      </div>
      {invalid ? (
        <p id="query-error" class="field-error" role="alert">
          <span aria-hidden="true">{"✗ "}</span>
          {VALIDATION_TEXT[props.validation as "too_short" | "too_long"]}
        </p>
      ) : null}
    </form>
  );
}
