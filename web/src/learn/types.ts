// Typed article data (M34 Learn). Pure data: no Preact import, so vite.config.ts can read slugs and dates for the sitemap.
export type Span = string | { readonly href: string; readonly text: string } | { readonly strong: string };
/** A run of text: a plain string, or spans with internal links / emphasis. */
export type Inline = string | readonly Span[];

export type Block =
  | { readonly kind: "p"; readonly text: Inline }
  | { readonly kind: "h3"; readonly id: string; readonly text: string }
  | { readonly kind: "ul" | "ol"; readonly items: readonly Inline[] }
  /** Worked example with clearly hypothetical numbers and explicit units. */
  | { readonly kind: "example"; readonly title: string; readonly steps: readonly Inline[]; readonly result?: Inline }
  | { readonly kind: "note"; readonly text: Inline }
  /** An item the owner must check before publishing (unverified or wording to re-check). Rendered as "[REVIEW: ...]". */
  | { readonly kind: "review"; readonly text: string }
  | { readonly kind: "table"; readonly caption: string; readonly head: readonly string[]; readonly rows: readonly (readonly string[])[] };

export interface Section { readonly id: string; readonly title: string; readonly blocks: readonly Block[] }

export type TopicId = "labels" | "ratios" | "units" | "valuescope";

export interface Source { readonly title: string; readonly publisher: string; readonly url: string }
export interface RelatedLink { readonly href: string; readonly text: string }

export interface Article {
  readonly slug: string;
  readonly title: string;
  /** Unique meta description (also the index summary). */
  readonly description: string;
  readonly topic: TopicId;
  readonly published: string; // YYYY-MM-DD
  readonly updated: string; // YYYY-MM-DD
  readonly lead: string;
  readonly sections: readonly Section[];
  readonly sources: readonly Source[];
  readonly related: readonly RelatedLink[];
}
