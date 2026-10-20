// Tiny History-API router (no dependency). Back/forward via popstate; deep links work because the Worker serves the SPA
// for any non-API path. Links are real <a href> elements so they work without JS-specific affordances.
import { createContext, type ComponentChildren } from "preact";
import { useContext } from "preact/hooks";
import { ARTICLE_SLUGS } from "../learn/index";

export type RouteName =
  | "home" | "search" | "product" | "compare" | "learn" | "about" | "methodology" | "privacy" | "terms" | "contact"
  | "affiliate" | "article" | "not_found";

export interface Route { readonly name: RouteName; readonly params: Readonly<Record<string, string>> }
export interface Loc { readonly path: string; readonly search: string; readonly hash: string }

const STATIC: Readonly<Record<string, RouteName>> = {
  "/": "home", "/search": "search", "/compare": "compare", "/learn": "learn", "/about": "about", "/methodology": "methodology",
  "/privacy": "privacy", "/terms": "terms", "/contact": "contact", "/affiliate-disclosure": "affiliate",
};

export function matchRoute(path: string): Route {
  const p = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const name = Object.prototype.hasOwnProperty.call(STATIC, p) ? STATIC[p] : undefined;
  if (name !== undefined) return { name, params: {} };
  const a = /^\/learn\/([a-z0-9-]+)$/.exec(p);
  if (a !== null) return ARTICLE_SLUGS.has(a[1] as string) ? { name: "article", params: { slug: a[1] as string } } : { name: "not_found", params: {} };
  const m = /^\/product\/([^/]+)$/.exec(p);
  if (m !== null) {
    try {
      return { name: "product", params: { id: decodeURIComponent(m[1] as string) } };
    } catch {
      return { name: "not_found", params: {} };
    }
  }
  return { name: "not_found", params: {} };
}

export interface NavOptions { readonly replace?: boolean; readonly keepScroll?: boolean }
export interface Router {
  readonly loc: Loc;
  navigate(href: string, opts?: NavOptions): void;
}

export const RouterContext = createContext<Router>({ loc: { path: "/", search: "", hash: "" }, navigate: () => undefined });
export const useRouter = (): Router => useContext(RouterContext);

export function readLocation(): Loc {
  return { path: window.location.pathname, search: window.location.search, hash: window.location.hash };
}

/** Internal navigation link: a plain anchor whose unmodified primary click is routed client-side. */
export function Link(props: {
  readonly href: string; readonly class?: string; readonly children: ComponentChildren; readonly "aria-current"?: "page" | undefined;
  readonly onClick?: () => void;
}) {
  const { navigate } = useRouter();
  return (
    <a
      href={props.href}
      class={props.class}
      aria-current={props["aria-current"]}
      onClick={(e) => {
        props.onClick?.();
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(props.href);
      }}
    >
      {props.children}
    </a>
  );
}
