# Contact email live test: isolated Worker (owner-run; NOT authorised by this document)

**Question:** can the `CONTACT_EMAIL` `send_email` binding send from `contact@valuescope.shop` to the verified Gmail
destination on Workers Free, without paid Email Sending onboarding? Cloudflare's docs conflict (see
`docs/m36-owner-actions.md`, contact activation, step 2).

**Config validation proves nothing about this.** A clean `wrangler types` parse shows only that the binding shape is
accepted. Sending eligibility is known only after step E.

Production (`valuescope`, `wrangler.production.jsonc`) is never touched. The test Worker is a separate Worker,
`valuescope-contact-test`.

## Harness
**Code and config:**
- **Entry:** `worker/src/contact-test.ts`. It reuses the real `handleContact` and its validation, and the real binding.
  There is no fake delivery.
- **Config:** `worker/wrangler.contact-test.example.jsonc`:
  - `workers_dev: true` (temporary), `preview_urls: false`, observability off;
  - no assets, routes, D1, queues or crons; one var, `CONTACT_TEST_TO` (placeholder; the real value only in the private
    copy, see "Recipient fix");
  - one `CONTACT_EMAIL` binding: `destination_address` is the placeholder, and the sender is fixed to
    `contact@valuescope.shop`.

**Access control:**
- It exposes only `GET /health` and `POST /api/contact`, both behind `Authorization: Bearer <CONTACT_TEST_TOKEN>`.
- The token is a Worker secret of at least 32 characters, compared in constant time.
- No token, a wrong token, an unknown path or a missing secret all return the same 404.
- At most 5 send attempts per isolate. This is best-effort; the token is the real control.

**Logging and errors:**
- No logs. The submitted text, the recipient and the error messages are never returned.
- On a send failure, an authorised caller gets only a sanitised `cfErrorCode` (`E_…` or `unknown`) and a redacted
  `diagnostic` object (see "Diagnostic re-test" below). Unauthorised callers get the same 404 as always.

**Private files (gitignored; never commit or paste them anywhere):**
- `worker/wrangler.contact-test.jsonc`, which holds the real destination;
- `worker/.contact-test-token`.

**The workers.dev URL contains the account subdomain.** Do not record it in the repo, docs, issues or chat logs. Use
`$URL` in the shell only.

## Cost
- Workers Free: the requests fall within the free daily allowance, and secrets are free.
- "Sends to verified destination addresses are always free" and "do not count toward your monthly quota or your daily
  sending limits" (Email Service limits, checked 2026-10-21).
- Expected cost: $0. Do not upgrade to Workers Paid or onboard a sending domain as part of this test. If the test
  fails, stop and decide separately.

## Owner-run steps (all from `worker/`; run `npx wrangler login` first if needed)
**A. Configure (local):**
```sh
cd worker
cp wrangler.contact-test.example.jsonc wrangler.contact-test.jsonc
# edit wrangler.contact-test.jsonc: replace verified-recipient@example.invalid with the verified Gmail destination
umask 077; openssl rand -hex 32 > .contact-test-token
git -C .. status --short   # must NOT list wrangler.contact-test.jsonc or .contact-test-token
```

**B. Deploy the test Worker only.** First check that the printed name is `valuescope-contact-test`. Without the secret,
every request returns 404.
```sh
npx wrangler deploy --config wrangler.contact-test.jsonc
npx wrangler secret put CONTACT_TEST_TOKEN --config wrangler.contact-test.jsonc < .contact-test-token
URL='https://valuescope-contact-test.<account-subdomain>.workers.dev'   # paste from deploy output; shell only
```
If the deploy itself rejects the `send_email` binding, record the error code (step H) and go to step I.

**C. Unauthorised requests are rejected.** Expect 404 for each:
```sh
curl -s -o /dev/null -w '%{http_code}\n' "$URL/health"
curl -s -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer wrong' "$URL/health"
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$URL/api/contact"
curl -s -o /dev/null -w '%{http_code}\n' "$URL/"
```

**D. Health.** Expect `{"ok":true,"contactBinding":true,"recipientConfigured":true}` (the first test predates
`recipientConfigured`):
```sh
curl -s -H "Authorization: Bearer $(cat .contact-test-token)" "$URL/health"; echo
```

**E. One test message:**
```sh
curl -s -X POST -H "Authorization: Bearer $(cat .contact-test-token)" -H 'Content-Type: application/json' \
  --data '{"name":"Live test","email":"reply-check@example.com","subject":"Binding test","message":"Verified-recipient binding test message."}' \
  "$URL/api/contact"; echo
```
- `202` with `{"accepted":true,…}` means Cloudflare accepted the send.
- `503` with a `cfErrorCode` means it was rejected (step H).

**F. Eligibility:**
- **202:** the binding and sender are accepted on Workers Free without onboarding.
- **`E_SENDER_NOT_VERIFIED` or `E_SENDER_DOMAIN_NOT_AVAILABLE`:** onboarding is required. Free verified-recipient mode
  is not available for this sender.

**G. Delivery.**
- In Gmail, check Inbox and Spam for the subject `[ValueScope contact] Binding test`.
- Open "Show original" and confirm `From: contact@valuescope.shop` and `Reply-To: reply-check@example.com`.
- Note the SPF and DKIM results.
- The Email Routing summary may show the send as "dropped" even when it was delivered; Gmail is the source of truth.

**H. Record the result, sanitised:**
- Note the HTTP status, the `cfErrorCode` and any deploy error code.
- Never record the URL, the token, the destination address or message headers in the repo.

**I. Clean up.** Always do this, including after a failure at any step.
```sh
npx wrangler delete --config wrangler.contact-test.jsonc   # confirm the prompt names valuescope-contact-test, NOT valuescope
curl -s -o /dev/null -w '%{http_code}\n' "$URL/health"      # expect a Cloudflare 404 or no Worker response
rm -f wrangler.contact-test.jsonc .contact-test-token; unset URL
```
- If the private config is already gone, use `npx wrangler delete --name valuescope-contact-test` instead.
- Deleting the Worker also removes its secret. If the deploy never succeeded, only the `rm` line is needed.
- If a URL still answers after deletion, wait a minute and retry. Then check the dashboard under Workers & Pages: only
  `valuescope` should remain.

## After the test
- **If it passed:** activating the production form is a separate, owner-approved step. Follow the contact activation
  steps in `docs/m36-owner-actions.md`, then the Gmail retention script.
- **If it failed:** the production form stays fail-closed. The options (onboarding, a Workers Paid upgrade, or another
  provider) each need a separate decision. None is taken here.

## Result of the first live test (2026-10-21)
- Unauthorised `GET /health`: 404. Authorised `GET /health`: 200 `{"ok":true,"contactBinding":true}`.
- The one `POST /api/contact`: 503 `service_unavailable`, `cfErrorCode: "unknown"`. The send threw without an `E_…`
  code. No delivery was confirmed. The one-send marker `~/.valuescope-contact-test-sent` exists.
- **Local evidence (emulator only, not the Cloudflare edge):** with the binding's `destination_address` set, the call
  shape `handleContact` uses (`to: undefined`) throws `TypeError: Cannot read properties of undefined (reading
  'email')` in the local emulator, while an explicit `to` equal to the destination succeeds. The installed runtime types
  also say "At least one of `to`, `cc`, or `bcc` must be provided". This is a hypothesis for the live failure, not a
  finding; the diagnostic re-test is meant to confirm or rule it out. The production handler is not changed.

## Recipient fix (local; harness only)
**Why:** Cloudflare's docs conflict on `to`. The send-bindings page says a `null` or `undefined` `to` uses the
configured `destination_address`. The Workers API page types `to` as required and lists `E_FIELD_MISSING` ("Missing
`to`, `from`, or `subject`"). In the local emulator, `to: undefined` and `to: null` both throw a `TypeError` with no
`code`, and an explicit `to` equal to the destination succeeds. The live 503 had no code either. This makes the missing
`to` the leading hypothesis. It is still not proven for the Cloudflare edge.

**What changed (temporary Worker only):**
- The recipient comes from `CONTACT_TEST_TO`, a plain var in the PRIVATE gitignored config set to the same verified
  address as `destination_address`. It is never taken from the request. If it is missing or not a single plain address,
  no send is attempted and the response says `recipient_not_configured`.
- The outgoing message is rebuilt from an allowlist: `to` (the configured recipient), `from`, `subject`, `text` and
  `replyTo` (the visitor's address, as in production). `cc`, `bcc`, headers, attachments, html and any other field are
  never forwarded. This matters because the local emulator does not check `cc`.
- The binding still pins the destination and the sender (`destination_address`, `allowed_sender_addresses`), so a wrong
  `CONTACT_TEST_TO` is rejected by Cloudflare rather than delivered elsewhere.
- **Production is unchanged.** `handleContact` still sends `to: undefined`. If the retry confirms the hypothesis,
  production needs its own separately approved change (an explicit recipient from private config) and review.

## Diagnostic re-test (owner-run; each step needs the owner's separate approval)
**What the harness returns on a failed send** (authorised callers only; HTTP 503):
```json
{
  "error": { "code": "service_unavailable", "...": "unchanged" },
  "cfErrorCode": "a listed E_ code, unlisted, or unknown",
  "diagnostic": {
    "errorName": "Error | TypeError | RangeError | SyntaxError | ReferenceError | DOMException | AbortError | TimeoutError | other_error | unknown_object | non_error | none",
    "errorCode": "a documented E_ code | unlisted | null",
    "classification": "recipient_not_configured | field_missing | validation_error | destination_not_allowed | sender_not_verified | sender_domain_unavailable | rate_limited | account_suspended | recipient_suppressed | delivery_failed | internal_error | listed_code_other | unlisted_code | recipient_missing | sender_not_allowed | not_entitled | property_of_undefined | unclassified",
    "keywords": ["fixed-list words found in the message, e.g. not, allowed, sender"]
  }
}
```
**Redaction:**
- Every field is a fixed label, a fixed-list word, or a code from Cloudflare's documented list.
- `errorCode` is read only from the error's structured `code` property (or its cause's). It is never taken from message
  text, so nothing can be lifted out of an address.
- A well-formed but undocumented code is reported only as `unlisted`.
- The raw message, stack, cause, addresses, URL, token and submitted text are never returned.

**J. Review the patch (local).** Read `worker/src/contact-test.ts`, `contact-test-message.ts`,
`contact-test-diagnostic.ts` and their tests; run from `worker/`:
```sh
npx vitest run --project node test/unit/contact-test-harness.test.ts
npx vitest run --project workers test/workers/contact-test-entry.test.ts
npx vitest run --project contact-emulator
git -C .. status --short   # must NOT list wrangler.contact-test.jsonc or .contact-test-token
```

**K. Update the private config only.** Keep the existing token: do not regenerate it or re-run `secret put`, since Worker
secrets survive a redeploy. In `wrangler.contact-test.jsonc`, add the var with the SAME verified address as
`destination_address`:
```jsonc
"vars": { "CONTACT_TEST_TO": "<the verified destination address>" }
```
Then check privately that it differs from the example only in those two address lines (do not paste the output):
```sh
diff wrangler.contact-test.example.jsonc wrangler.contact-test.jsonc
git -C .. status --short   # still must NOT list the private config
```

**L. Redeploy only the test Worker.** Confirm the printed name is `valuescope-contact-test`. The deploy output lists
the var's value, so do not paste it:
```sh
npx wrangler deploy --config wrangler.contact-test.jsonc
```

**M. Health checks.** Expect 404, then `{"ok":true,"contactBinding":true,"recipientConfigured":true}`. If it shows
`recipientConfigured:false`, stop and fix step K; do not send:
```sh
URL="$(tr -d '[:space:]' < ~/.valuescope-contact-test-url)"
curl -s -o /dev/null -w '%{http_code}\n' "$URL/health"
curl -s -H "Authorization: Bearer $(cat .contact-test-token)" "$URL/health"; echo
```

**N. One new send**, only after separately authorising it. First reset the previous marker, then send exactly once:
```sh
rm ~/.valuescope-contact-test-sent
touch ~/.valuescope-contact-test-sent
curl -s -o /tmp/vs-contact-body -w '%{http_code}\n' -X POST -H "Authorization: Bearer $(cat .contact-test-token)" \
  -H 'Content-Type: application/json' \
  --data '{"name":"Live test","email":"reply-check@example.com","subject":"Binding test","message":"Verified-recipient binding test message."}' \
  "$URL/api/contact"
python3 -c 'import json; b=json.load(open("/tmp/vs-contact-body")); print(json.dumps({k:b.get(k) for k in ("accepted","cfErrorCode","diagnostic")}))'
rm -f /tmp/vs-contact-body
```
Do not re-run the old Step 3 script: it checks for the old health body and would abort.

**O. Report** only the HTTP status and the printed `accepted`, `cfErrorCode` and `diagnostic` fields. They contain no
addresses, URL or token.

**P. Check delivery and activity.** Look in Gmail Inbox and Spam for `[ValueScope contact] Binding test` (as in step
G), and check the Cloudflare dashboard Email Routing / Email Service activity for valuescope.shop. Report only the
status or reason, not addresses.

**Q. Delete the test Worker** as in step I (`npx wrangler delete --config wrangler.contact-test.jsonc`, or
`npx wrangler delete --name valuescope-contact-test`). Then remove the private files, `~/.valuescope-contact-test-url`
and `~/.valuescope-contact-test-sent`.

**What the retry can establish:**
- **202** and a delivered email: an explicit `to` works on Workers Free without onboarding, and the missing `to` was the
  cause.
- **503**: the error class, any documented code, and the matching known failure. For example, `sender_not_verified` or
  `sender_domain_unavailable` means the sending domain must be onboarded, and `destination_not_allowed` means
  `CONTACT_TEST_TO` doesn't match the binding.

**What it cannot establish:**
- the exact wording of an `unclassified` error;
- delivery, beyond what Gmail shows;
- anything about the production Worker, which still sends `to: undefined`.

The local emulator accepting the corrected message does not prove Cloudflare will.

## Result of the explicit-recipient retry (2026-10-21)
- Unauthorised `GET /health`: 404. Authorised: 200 `{"ok":true,"contactBinding":true,"recipientConfigured":true}`.
- The one `POST /api/contact`: **202 `{"accepted":true}`**. Cloudflare accepted the send from `contact@valuescope.shop`
  with an explicit `to` on Workers Free, without sending-domain onboarding. The missing `to` is the likely cause of the
  first 503.
- **Delivery confirmed by the owner:** the message arrived in Gmail. Production then still sent `to: undefined`;
  the local production fix and its activation steps are in `docs/m36-owner-actions.md` (contact form activation).
