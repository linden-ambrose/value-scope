// Shared editorial chrome: the visible draft status and breadcrumbs (articles, Learn index and trust pages).
import { Link } from "./router";

export const DRAFT_LABEL = "Editorial draft, pending owner review";

/** "2026-10-20" -> "20 October 2026" (fixed, locale-independent). */
export function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m === null) return iso;
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${Number(m[3])} ${months[Number(m[2]) - 1] ?? ""} ${m[1]}`;
}

export function DraftStatus(props: { updated: string; label?: string }) {
  return (
    <p class="draft-status">
      <span class="draft-badge">{props.label ?? DRAFT_LABEL}</span>
      <span class="muted"> Draft last revised <time dateTime={props.updated}>{longDate(props.updated)}</time></span>
    </p>
  );
}

export function Breadcrumbs(props: { trail: readonly { href?: string; text: string }[] }) {
  return (
    <nav aria-label="Breadcrumb" class="breadcrumbs">
      <ol>
        {props.trail.map((c, i) => (
          <li key={`${i}-${c.text}`}>
            {c.href !== undefined ? <Link href={c.href}>{c.text}</Link> : <span aria-current="page">{c.text}</span>}
          </li>
        ))}
      </ol>
    </nav>
  );
}

