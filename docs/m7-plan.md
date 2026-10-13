# M7 working plan (Overseer; baseline HEAD 8cbdaa9, M6 committed, tree clean at start)

Packages approved by the user: `preact@10.29.8` (web dependency), `jsdom@30.1.1` (web devDependency), reusing the installed `vite@8.3.4`/`vitest@4.1.11`. No router, CSS framework, state library, testing library or `@preact/preset-vite` (JSX via Vite's esbuild `jsxImportSource: "preact"`).

## Architecture
- `web/` is an npm workspace (`@valuescope/web`), built by Vite into `web/dist`, served by the SAME Worker through Workers Static Assets (`assets.directory = ../web/dist`, `run_worker_first = ["/api/*"]`); no second Worker, no backend.
- Public types come from `@valuescope/contracts` via `import type` ONLY (no contracts runtime in the bundle). The API shapes are exactly the M6 responses (docs/data-contracts.md section 14).
- Secrets: the bundle contains no env access; nothing is stored in localStorage/sessionStorage/cookies except (optionally) a non-sensitive last query string; no admin UI. A build-output grep test enforces forbidden tokens.

## Rules (acceptance)
R1 "Verified" badge ONLY when `item.verification.allVerified === true`; otherwise per-aspect labels (nutrition / quantities / price / ranking) from the four booleans, and ranked_unverified values are labelled "Estimate" and never presented as comparable to `ranked`.
R2 Three sections: ranked, rankedUnverified ("estimated"), unrankable (with human reasons). `rankedUnverified.rank` is never shown as a rank comparable to `ranked`.
R3 Per-basis units are explicit (per serving / per 100 g / per package); `packCountState !== 'verified'` shows "pack count assumed"; missing values render "not available", never a default.
R4 Titles/brands render as text nodes (no innerHTML). Product link: derived from a valid ASIN (`https://www.amazon.com/dp/<ASIN>`) or an `https` `productUrl` whose hostname is in the allowlist (no userinfo, no port, no javascript:/data:); otherwise no link. `rel="noopener noreferrer nofollow"`.
R5 Failed searches show the failure block only; NEVER a fabricated or cached "previous" list for that search. A 304 is reused only against a cached body for the same URL+ETag held in memory.
R6 Retry-After and `retry.nextRetryAt` honoured; polling uses `poll.intervalMs` bounded to [1 s, 60 s] with exponential backoff on network errors (max 5), stops at terminal status, aborts on unmount/new search.
R7 Capacity/disabled: `search_capacity_reached` / `capacity` notices show the reason text and the derived `resetsAt`; copy never implies scraping can run now (`scraping_disabled`, `provider_disabled`-mapped failures).
R8 Accessibility: landmarks, labelled form, `aria-live` status region for poll progress/state changes, keyboard operable, focus management on results/error, visible focus, no colour-only meaning.
R9 Sample data mode is clearly labelled "Sample data, not live listings" and is only enabled by an explicit `?demo=1` query flag.
