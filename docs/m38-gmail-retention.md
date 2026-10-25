# M38 Gmail contact retention

Status (owner-confirmed, recorded 2026-10-22): **activated.**
- Labels and the filter are configured, and the `inspectDryRun` dry run passed.
- The first live run (`DRY_RUN = false`, manual `runRetention`) passed with zero threads trashed.
- The monthly trigger is installed and verified.
- **Still to monitor:** the first scheduled run (day 1 of next month, about 03:00). Check `lastRunSummary` and the
  Executions list afterwards.
- The production contact form is NOT operational yet (`docs/m36-owner-actions.md`), so the mailbox holds no
  form-delivered messages.

## Policy
Contact mail arrives in a Gmail mailbox. Threads are identified only by the user label `ValueScope/Contact`. A monthly run moves a thread to Trash when at least three calendar months have passed since its latest message (`getLastMessageDate()`, so any reply, incoming or sent, restarts the clock). The label `ValueScope/Legal-Hold` always wins. Nothing is permanently deleted. Unlabelled mail is never touched.

## Implementation (`tools/gmail-retention/`)
- `retention.js`: pure logic (`addCalendarMonths`, `isEligible`, `classifyThread`, `planRun`, `summarise`). Runs in Apps Script as globals and in Node via `module.exports`.
- `Code.gs`: thin adapter. `runRetentionWith(services, cfg)` is the core with injected services; `runRetention()` passes the real `GmailApp`, `PropertiesService`, `Utilities`, `console`. Also `inspectDryRun()` (forces dry run) and `installMonthlyTrigger()` (owner-run only, called nowhere).
- Design decisions:
  - Timezone: calendar arithmetic is in UTC, so the result is the same in Node and Apps Script whatever the project timezone. Month-end clamping: Nov 30 + 3 months = Feb 28 (Feb 29 in leap years). Effect of the timezone choice is at most hours, immaterial for a monthly run.
  - Fail closed: invalid or missing date, non-array or non-string labels, no exact `ValueScope/Contact` label, thread in Trash or Spam, all skipped (never trashed). A thread also carrying the hold label (matched case-insensitively) is kept even if its date is invalid.
  - Missing labels: BOTH labels are required. If either does not exist the run records status `error` and throws, rather than risk ignoring a hold.
  - `DRY_RUN = true` by default. Everything is read first (no mutation, so label pagination is stable), then trashed in batches of 100 via `GmailApp.moveThreadsToTrash`. A failing batch is retried at most 2 times (1 s, 2 s backoff), then counted as failed.
  - Time budget 4.5 min (limit 6 min). On reaching it the run stops with status `incomplete`; the next run continues safely because already-trashed threads are skipped.
  - Read-phase failures (label lookup, `getThreads`, or any thread accessor such as `getLastMessageDate`/`getLabels` throwing) abort the WHOLE run before any trashing: status `error`, `phase: "read"`, counts so far, no error text. Decision: abort rather than skip the unreadable thread, because a partial read could hide a legal hold. Code.gs resolves `planRun`/`summarise` lazily inside functions, so file order in the Apps Script project does not matter.
  - Status `error` or `incomplete` makes the run throw at the end so the execution is marked failed and the standard failure notification is sent. Summary (time, status, counts, dryRun) is stored in script property `lastRunSummary`. Logs hold counts and status only, never subjects, addresses, names or error text.
  - No permanent-delete path: no `Gmail.Users.Threads.remove`, no Advanced Service (a test checks the source).

## Verified facts (checked 2026-10-20)
- Trash: https://support.google.com/mail/answer/7401 : recoverable "up to 30 days after deletion", then permanently deleted. Backups are not mentioned, so nothing is promised.
- Quotas: https://developers.google.com/apps-script/guides/services/quotas (consumer): script runtime 6 min/execution; triggers total runtime 90 min/day; email read/write (excluding send) 20,000/day; exceeding a quota throws and stops execution.
- Threads: https://developers.google.com/apps-script/reference/gmail/gmail-thread : `getLastMessageDate()` is the most recent message; `getLabels()` returns user-created labels; thread IDs vary with the messages they contain.
- Batch limits: https://developers.google.com/apps-script/reference/gmail/gmail-app states none for `moveThreadsToTrash` or label `getThreads`. UNVERIFIED, hence batches of 100.
- Not verified: that `isInTrash`/`isInSpam` behave as assumed on label results (code tolerates their absence, and trashed threads are then not distinguished; re-trashing a trashed thread is harmless but is counted). Treat as UNVERIFIED.

## Testing
Command (from the repo root; Node 22 needs the glob, a bare directory path fails): `node --test "tools/gmail-retention/*.test.js"`
Result: 26 tests, 26 pass, 0 fail. Coverage includes read-phase failures, load order in a vm context, partial-batch failure; month ends, Feb 28/29, leap years, exact boundary instant, UTC note, reply restarts clock, legal hold, ambiguous/invalid/missing inputs, unrelated, trash and spam, dry run never calls trash, batching at 100, time-budget stop, retry then error, transient recovery, interrupted run idempotency, log redaction with sentinel subject/sender/name, missing labels. A local `package.json` (`commonjs`) is needed because the repo root is ESM. No Gmail was contacted.

## Gmail setup (owner)
1. Create labels `ValueScope/Contact` and `ValueScope/Legal-Hold` (both must exist).
2. Create a filter: `from:contact@valuescope.shop OR subject:"[ValueScope contact]"` , action: apply label `ValueScope/Contact`.
3. Limitation: the filter labels only matching incoming messages. The thread, and so `getLastMessageDate()`, includes your replies and the visitor's replies when Gmail threads them. If a visitor reply is not threaded, that message stays unlabelled and is NOT cleaned automatically; label it manually.
4. For any dispute or legal matter, add `ValueScope/Legal-Hold` to the thread before the next run.

## Activation (done by the owner; steps kept for reference and re-installation)
1. Create a standalone Apps Script project in the same Google account. Paste `retention.js` and `Code.gs`.
2. Run `inspectDryRun`, authorise the Gmail scope, review the logged counts.
3. Set `DRY_RUN = false`, run `runRetention` once manually, check Trash.
4. Run `installMonthlyTrigger` once (monthly, day 1, about 03:00 in the project timezone).

## Monitoring

- **A repeated `phase: "read"` error** usually means one contact thread cannot be read. The run aborts on purpose, so
  that a hidden legal hold is never skipped. Find the thread in `ValueScope/Contact`, then repair it, move it to
  `ValueScope/Legal-Hold`, or remove the contact label from it if it is not a contact thread. Until then no clean-up
  happens.
Script property `lastRunSummary` (time, status, phase, counts, dryRun; written at the end of every run that reaches the summary step, including read and trash failures, but not if the script is killed by a quota or timeout, or the property write itself fails); the Apps Script Executions list; failure emails (sent because error/incomplete runs throw). A missing monthly execution means the trigger is gone.

## Rollback
Delete the trigger in the Triggers page, set `DRY_RUN = true`, restore wanted threads from Trash within 30 days.

## Quotas
Per run: roughly one label read per page and one trash call per 100 threads, far below 20,000 reads/writes per day. Runtime is capped at 4.5 min of the 6 min limit and 90 min/day trigger runtime is not approached.

## Limitations
- Trash keeps items up to 30 days; Google backups are outside our control.
- Effective active-mailbox retention is up to about 4 months: the 3-month threshold plus up to 1 month until the next monthly run.
- Unthreaded replies and anything outside the label are not cleaned. Not legal advice.

## Owner actions
Done: labels and filter, dry run, first live run (0 trashed), monthly trigger. Remaining: check `lastRunSummary` and the Executions list after the first scheduled run; add legal holds when needed; label unthreaded visitor replies manually.
