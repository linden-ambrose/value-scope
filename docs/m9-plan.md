# M9 plan: predeployment validation (platform developer). LOCAL/READ-ONLY.

Baseline: M8 at 0f7855f. No remote operation, no package change, no source/migration/wrangler.jsonc change.

## Inventory: exists vs delta

| Area | Exists | M9 delta |
|---|---|---|
| Config assertions | `wrangler-assets-config.test.ts`, `wrangler-readiness.test.ts` (base config only) | `staging-template.test.ts`: isolation, placeholder id, no secrets/routes, mirrors queues/crons, deploy lines only in PROPOSED section |
| Real-HTTP behaviour | workerd/Miniflare unit-integration tests via vitest pool; no `wrangler dev` run | `worker/scripts/local-smoke.mjs`: 17 checks over `wrangler dev --local` (assets, API, admin ladder, crons, fail-closed) |
| Staging plan | prose in `deployment-readiness.md` (`vs-staging-` prefix) | `staging-validation.md`, `wrangler.staging.example.jsonc` (suffix naming), approval table |
| Edge proof | listed as requiring staging | unchanged: still EU; plan only |

Local findings (recorded in staging-validation.md A.1, no code changed): `/__scheduled` is swallowed by the SPA fallback (use `/cdn-cgi/handler/scheduled`); admin stats is 503 on a fresh D1 until the hourly sweep opens the budget period.

## Pending approvals (owner)

1. Account id and Free-plan confirmation; acceptance of a public `workers.dev` hostname (or no staging edge smoke).
2. Create staging D1 and 4 queues.
3. Apply migrations 0001 then 0002 to staging (forward-only; Time Travel bookmark first).
4. Deploy staging Worker; set `ADMIN_TOKEN` and `IP_HASH_SALT` (staging only).
5. Run the narrow smoke (writes listed in staging-validation.md C-5), then teardown.
6. Unchanged and out of scope: `PRUNE_APPLY`, production deploy, any provider key, G-LIVE-SCRAPE and its blockers (staging-validation.md F).
