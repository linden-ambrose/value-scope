import type { RecentQuery } from "@valuescope/contracts";

export function RecentQueries(props: { readonly queries: readonly RecentQuery[]; readonly onPick: (q: string) => void }) {
  if (props.queries.length === 0) return null;
  return (
    <section class="recent" aria-labelledby="recent-title">
      <h2 id="recent-title">Recent searches</h2>
      <ul class="chips">
        {props.queries.slice(0, 10).map((q) => (
          <li key={`${q.marketplace}:${q.query}`}>
            <button type="button" class="chip" onClick={() => props.onPick(q.query)}>{q.query}</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
