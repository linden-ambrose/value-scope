# M36: publication readiness, contact form, content approval prep (local only; no deploy)

**Start gate:** M35 committed (`fa33a31`). The only pending change is the agent-log line recording the owner's own M35
step 1-2 deploy.

**Boundaries:**
- No deploys, Cloudflare/DNS changes, remote operations or provider calls.
- No new dependencies, secrets, staging or commits.
- No contact-service activation.
- Nutrition, ranking, label gate and missing/invalid semantics are frozen.

## Audit (Overseer)
- **Contact page:** `web/src/pages/ContentPages.tsx` ~l.155-158 has only an `[OWNER REVIEW]` placeholder.
- **Worker:** the website-first Worker (`worker/src/http/website-first.ts`) has no storage, queues or secrets. Its CSP is
  `connect-src 'self'`, so a same-origin `/api/contact` needs no CSP change.
- **Remaining markers:** 10 `<Owner/>` and 8 `<Legal/>` in ContentPages, 11 article `kind:"review"` items and the draft
  banners. They are mapped in `docs/m35-deployment-plan.md` §M.
- **Open lows:**
  - The website-first 429 message says "Saved results can still be viewed" (shared `worker/src/api/errors.ts:23`).
  - Plan §M Contact row cites l.152 (actually ~158).
  - The `compose.ts` JSDoc is displaced by `SYSTEM_CLOCK`.
  - The explicit-DB website-first test does not call `queue`.
  - Nutrient-ratios article l.69 says "usually in milligrams per serving" without a source.

## Contact delivery decision: Cloudflare Email Service `send_email` binding (verified-destination mode)
Sources were read on 2026-10-20 at developers.cloudflare.com:
- `/email-routing/email-workers/send-email-workers/`
- `/email-service/configuration/send-bindings/`
- `/email-service/platform/limits/`

What they say:
- **Structured send:** `env.<BINDING>.send({ to, from, subject, text, replyTo })` is the recommended API. No MIME library
  is needed, so there is no new dependency.
- **Single destination:** "destination_address: The binding can only send to the single destination address configured
  here."
- **Allowed senders:** "allowed_sender_addresses: The binding can only send from the addresses listed in this allowlist."
- **Sender domain:** "The sender address must belong to an onboarded Email Service domain."
- **Before onboarding:** "you can send emails only to verified destination addresses in your account."
- **Cost:** "Sends to verified destination addresses are always free."
- **Not documented on the pages read:** plan requirements and the daily quota. Both are UNVERIFIED.

**Chosen design:**
- The Worker sends each valid submission to ONE owner-verified address, from `contact@valuescope.shop`, with `replyTo` set
  to the visitor's email.
- **Nothing is stored.** No D1 or KV is used, and message content is never logged.
- **No transport, fail closed.** With the binding absent, which is today's production config, `GET /api/contact` returns
  `{available:false}` and `POST` returns `503 service_unavailable`. The page then shows an honest "the contact form is not
  available yet" state and never shows success.
- **Owner activation steps:**
  1. Onboard `valuescope.shop` to Email Service. This creates DNS records.
  2. Verify the destination mailbox.
  3. Add the binding to `wrangler.production.jsonc`.
  4. Redeploy.

  None of this is done in M36.

**Spam and abuse controls (no storage available):**
- Honeypot field and a minimum fill time of 3 s, which is client-reported and a low-cost filter only.
- Strict length limits, an 8 KiB body cap and JSON only.
- CR/LF rejection in header fields, so no header injection.
- One recipient fixed by the binding, so there is no open relay.
- Generic errors.
- **Gaps:** there is no per-IP rate limit (no storage). Turnstile and a Workers rate-limiting binding are documented as
  owner options, not built: each needs new config or a secret.

## Frozen contract (additive; Overseer)
In `packages/contracts/src/public/api.ts`: `ContactRequest`, `ContactAcceptedResponse` and `ContactStatusResponse`.
Errors reuse the existing `ApiError` codes: `invalid_request`, `payload_too_large`, `method_not_allowed` and
`service_unavailable`.

## Tasks
- **T1, platform-developer (worker):**
  - `worker/src/http/contact.ts`: validation, honeypot and timing checks, the transport adapter over the `send_email`
    binding (`env.CONTACT_EMAIL`, optional in Env), and the 202/400/413/503 responses.
  - Routed in both website-first and full mode.
  - Website-first 429 message: "New searches are switched off in this release; there are no saved results to show."
    Full mode is unchanged.
  - Lows: the compose JSDoc, and a queue call in the explicit-DB test.
  - Tests with a mocked binding: success only after `send` resolves; send rejects gives 503; absent gives 503 and
    `{available:false}`; header injection; limits; honeypot; no logging of content.
- **T2, frontend-developer (web):**
  - The Contact form: accessible, with client validation matching the server. Success shows only on 202; 503 shows an
    honest unavailable state; status is checked on load.
  - Category A wording fixes in trust pages (implementation facts), and Privacy and Contact disclosures for the form.
  - Resolve article `[REVIEW]` flags only where `docs/m34-sources.md` supports it, or by conservative rewrite. The rest
    stay flagged.
  - Draft banners stay. B and C markers stay.
- **Overseer:** `docs/m36-owner-actions.md` (A/B/C with proposed wording) and the plan §M line fix.
- **QA:** one Opus review.

## Acceptance (frozen)
- **D1** The contact form and endpoint work against a mocked transport, and fail closed when none is configured. No false
  success is possible.
- **D2** Server-side validation, limits, spam controls and header-injection safety. Content is never stored, logged or
  publicly exposed.
- **D3** Privacy and Contact accurately disclose the form's behaviour, both today (unavailable) and once configured.
- **D4** Article flags are resolved only with existing sources or conservative rewrites. No new claims or citations.
- **D5** Owner and legal items are consolidated as A/B/C with proposed wording. B and C remain marked and unapproved.
- **D6** The website-first API wording matches the UI, and search suggestions stay disabled.
- **D7** Design, ranking, privacy, SEO, the public/preview split and missing/invalid semantics are preserved.
- **D8** Independent Opus QA PASS.
