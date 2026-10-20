// ValueScope site shell: router, header/footer, per-route SEO, shared search controller, registry and compare selection.
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import type { ApiClient } from "./types";
import { createSearchController, type SearchController, type SearchState } from "./state/search-machine";
import { Logo } from "./brand/Logo";
import { Link, matchRoute, readLocation, RouterContext, type Loc, type NavOptions, type Route } from "./site/router";
import { applyMeta } from "./site/seo";
import { SiteContext, failureText, type RegistryState, type Site } from "./site/context";
import type { KeyValueStore } from "./site/storage";
import { compareReduce, EMPTY_COMPARE } from "./compare/store";
import { HomePage } from "./pages/HomePage";
import { SearchPage } from "./pages/SearchPage";
import { ProductPage } from "./pages/ProductPage";
import { ComparePage } from "./pages/ComparePage";
import {
  AboutPage, AffiliatePage, ContactPage, LearnPage, MethodologyPage, NotFoundPage, PrivacyPage, TermsPage,
} from "./pages/ContentPages";

export interface AppProps {
  readonly client: ApiClient;
  readonly controller?: SearchController;
  readonly now?: () => number;
  /** Private preview build only: marks every page noindex. */
  readonly preview?: boolean;
  /** Private preview build only: the synthetic-data banner (kept out of the public bundle). */
  readonly banner?: ComponentChildren;
  readonly storage?: KeyValueStore | null;
}

const MORE_LINKS: readonly [string, string][] = [
  ["/about", "About"], ["/methodology", "Methodology"], ["/privacy", "Privacy"], ["/terms", "Terms"], ["/contact", "Contact"],
  ["/affiliate-disclosure", "Affiliate disclosure"],
];

function Page({ route }: { route: Route }) {
  switch (route.name) {
    case "home": return <HomePage />;
    case "search": return <SearchPage />;
    case "product": return <ProductPage key={route.params["id"]} id={route.params["id"] ?? ""} />;
    case "compare": return <ComparePage />;
    case "learn": return <LearnPage />;
    case "about": return <AboutPage />;
    case "methodology": return <MethodologyPage />;
    case "privacy": return <PrivacyPage />;
    case "terms": return <TermsPage />;
    case "contact": return <ContactPage />;
    case "affiliate": return <AffiliatePage />;
    case "not_found": return <NotFoundPage />;
  }
}

function Header({ route }: { route: Route }) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { setOpen(false); }, [route]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onClick = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("click", onClick); };
  }, [open]);
  const cur = (n: Route["name"]) => (route.name === n ? "page" as const : undefined);
  return (
    <header class="site-header">
      <div class="header-inner">
        <Link href="/" class="brand-link"><Logo /><span class="sr-only"> home</span></Link>
        <nav aria-label="Main" class="main-nav">
          <Link href="/search" aria-current={cur("search")}>Search</Link>
          <Link href="/learn" aria-current={cur("learn")}>Learn</Link>
          <div class="menu" ref={menuRef}>
            <button type="button" class="menu-btn" aria-expanded={open ? "true" : "false"} aria-controls="more-menu" onClick={() => setOpen((v) => !v)}>
              More
            </button>
            {open ? (
              <ul id="more-menu" class="menu-list">
                {MORE_LINKS.map(([href, text]) => (
                  <li key={href}><Link href={href} aria-current={matchRoute(href).name === route.name ? "page" : undefined}>{text}</Link></li>
                ))}
              </ul>
            ) : null}
          </div>
        </nav>
      </div>
    </header>
  );
}

function Footer() {
  return (
    <footer class="site-footer">
      <div class="footer-inner">
        <Logo />
        <nav aria-label="Footer">
          <ul>
            <li><Link href="/search">Search</Link></li>
            <li><Link href="/learn">Learn</Link></li>
            {MORE_LINKS.map(([href, text]) => <li key={href}><Link href={href}>{text}</Link></li>)}
          </ul>
        </nav>
        <p class="muted small">Label values are read from images and are unverified. ValueScope is informational and not medical advice.</p>
      </div>
    </footer>
  );
}

export function App(props: AppProps) {
  const now = props.now ?? (() => Date.now());
  const preview = props.preview === true;
  const owned = props.controller === undefined;
  const controller = useMemo(() => props.controller ?? createSearchController({ client: props.client, now }), [props.controller, props.client]);
  const [search, setSearch] = useState<SearchState>(controller.getState());
  const [loc, setLoc] = useState<Loc>(readLocation);
  const [registry, setRegistry] = useState<RegistryState>({ phase: "loading" });
  const [regTick, setRegTick] = useState(0);
  const [compare, dispatchCompare] = useReducer(compareReduce, EMPTY_COMPARE);
  const startedQuery = useRef<string | null>(null);
  const lastSearchHref = useRef("/search");
  const firstRender = useRef(true);

  useEffect(() => {
    setSearch(controller.getState());
    const off = controller.subscribe(setSearch);
    return () => { off(); if (owned) controller.cancel(); };
  }, [controller]);

  useEffect(() => {
    const onPop = () => setLoc(readLocation());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (props.client.getMetricRegistry === undefined) { setRegistry({ phase: "unavailable", message: "Ratios are not available." }); return; }
    const ctl = new AbortController();
    setRegistry({ phase: "loading" });
    void props.client.getMetricRegistry(ctl.signal).then((o) => {
      if (ctl.signal.aborted) return;
      setRegistry(o.kind === "ok" || o.kind === "not_modified" ? { phase: "ready", registry: o.body } : { phase: "unavailable", message: failureText(o) });
    });
    return () => ctl.abort();
  }, [props.client, regTick]);

  // A different search (new id) clears the compare selection.
  const searchId = search.search?.searchId ?? null;
  useEffect(() => { if (searchId !== null) dispatchCompare({ type: "search_changed", searchId }); }, [searchId]);

  const route = useMemo(() => matchRoute(loc.path), [loc.path]);
  if (route.name === "search") lastSearchHref.current = `/search${loc.search}`;

  useEffect(() => {
    applyMeta(route.name, loc.path, { noindex: preview });
    if (firstRender.current) { firstRender.current = false; return; }
    document.querySelector<HTMLElement>("main h1")?.focus();
  }, [loc.path, route.name]);

  const router = useMemo(() => ({
    loc,
    navigate(href: string, opts: NavOptions = {}) {
      const u = new URL(href, window.location.origin);
      const next = { path: u.pathname, search: u.search };
      if (next.path === loc.path && next.search === loc.search) return;
      if (opts.replace === true) window.history.replaceState(null, "", u.pathname + u.search);
      else window.history.pushState(null, "", u.pathname + u.search);
      setLoc(next);
      if (opts.keepScroll !== true && next.path !== loc.path) {
        try { window.scrollTo(0, 0); } catch { /* not supported */ }
      }
    },
  }), [loc]);

  const site: Site = {
    client: props.client, preview, now, controller, search, startedQuery, registry, retryRegistry: () => setRegTick((n) => n + 1),
    compare, dispatchCompare, lastSearchHref: lastSearchHref.current, storage: props.storage,
  };

  return (
    <RouterContext.Provider value={router}>
      <SiteContext.Provider value={site}>
        <a class="skip-link" href="#main">Skip to content</a>
        {props.banner ?? null}
        <Header route={route} />
        <main id="main" tabIndex={-1}>
          <Page route={route} />
        </main>
        <Footer />
      </SiteContext.Provider>
    </RouterContext.Provider>
  );
}
