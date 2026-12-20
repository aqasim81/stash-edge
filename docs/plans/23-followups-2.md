# Plan: [fu2] Follow-ups from #2 (#23)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/23-followups-2
Spec: PRD.md section 5 (U4: see why a link failed, retry it), section 6.2 (Queue consumer, dead letter queue),
section 9 (API: `POST /api/links`), section 11 (Reliability, Security)

## Goal

Five small fixes found by the run of #2, each with a test: a link whose message goes to the dead letter queue ends
`failed` instead of `queued`; a `failed` link can be saved again and is queued again; the siteverify call has a 5 s
timeout; the form says clearly when the Turnstile script did not load; and the name-only limit of the SSRF check is
written down where the code and the decisions log can be read.

## Docs brief

From the docs-researcher, 2026-12-21.

**Queues: last delivery and the DLQ**

- `message.attempts` starts at 1. With `max_retries: 3` a message is retried 3 times, "fails delivery on the fourth
  time and is written to a Dead Letter Queue", so the last delivery has `attempts === 4` (`attempts > max_retries`;
  inferred, no page states the number). [javascript-apis](https://developers.cloudflare.com/queues/configuration/javascript-apis/),
  [pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- `retry()` and `retryAll()` count toward `max_retries`; a message at the limit goes to the DLQ.
  [configuration](https://developers.cloudflare.com/workers/wrangler/configuration/),
  [batching-retries](https://developers.cloudflare.com/queues/configuration/batching-retries/)
- An uncaught exception in `queue()` fails the whole batch (retried), unless messages were acked one by one.
  [javascript-apis](https://developers.cloudflare.com/queues/configuration/javascript-apis/)
- A DLQ can have its own consumer (`batch.queue` tells the queues apart), but consuming it acks and removes the
  messages; with no consumer they stay up to 4 days (24 hours on Workers Free, see #2).
  [dead-letter-queues](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)

**Workflows: instance ids**

- `create()` throws `instance.already_exists` and `createBatch()` reports code `10405` for an id whose instance has
  not passed its retention; a finished instance keeps its id. Retention defaults: 3 days on Free, 7 on Paid (at most
  30). The same id can run again only by `restart()` of the existing instance, or after retention.
  [workers-api](https://developers.cloudflare.com/workflows/build/workers-api/),
  [retention](https://developers.cloudflare.com/changelog/post/2026-09-10-paid-retention-default/)

**Turnstile siteverify**

- The docs ask for a reasonable timeout, retries and a fallback on the server-side call; the Workers example uses
  `signal: AbortSignal.timeout(10_000)` and answers 403 on any error. `idempotency_key` makes retries safe (not used
  here). [server-side-validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/),
  [spin](https://developers.cloudflare.com/turnstile/spin/)
- `AbortSignal.timeout()` works in Workers inside a request context (not at module top level).
  [changelog](https://developers.cloudflare.com/changelog/post/2026-08-19-abort-signal-global-scope/)
- The error name on timeout is not confirmed (`TimeoutError` by the spec, `AbortError` in older examples), so the
  code catches any error, as it does today.

**Turnstile client**

- `turnstile.getResponse()` returns "the current response token"; what it gives before the challenge is solved, and
  a documented way to detect a script that did not load, are not documented. With the implicit render used here, a
  missing script means the global `turnstile` is `undefined`.
  [client-side-rendering](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/)

**Outbound fetch and private networks**

- Deployed Workers refuse private, loopback and link-local IP literals (403, error 1003) and hostnames that resolve
  to them (530, error 1016); this runs at the edge only, not in `wrangler dev`.
  [fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections)
- Workers VPC (beta) reaches private networks over Tunnel, Mesh or WAN: a `vpc_services` binding is fixed to one host
  and port; a `vpc_networks` binding reaches any host. The IP protections are documented for global `fetch()` only, so
  a fetch through such a binding is assumed unprotected (not confirmed).
  [workers-vpc](https://developers.cloudflare.com/workers-vpc/)

**D1**

- SQLite upsert supports `DO UPDATE ... WHERE`, but whether `meta.changes` is 0 when the WHERE is false is not
  confirmed; a plain `UPDATE ... WHERE url = ? AND status = 'failed'` reports `meta.changes` reliably, so the plan
  uses a second statement instead of an upsert. [upsert](https://sqlite.org/lang_upsert.html),
  [return-object](https://developers.cloudflare.com/d1/worker-api/return-object/)

## Design

- **Bindings to add to `wrangler.jsonc`:** none. No change to `wrangler.jsonc` and no remote resource.
- **Files to add or change:**
  - `src/link-status.ts` (new):
    - `QUEUE_MAX_RETRIES = 3`, with a doc comment: must equal `max_retries` of the `stash-links` consumer in
      `wrangler.jsonc` (a config test checks it).
    - `markQueuedLinkFailed(db, linkId, error): Promise<boolean>` runs
      `UPDATE links SET status = 'failed', error = ? WHERE id = ? AND status = 'queued'` (bound parameters) and
      returns whether a row changed. It never throws: `prepare`, `bind` and `run` are all inside one `try`, and a D1
      error is caught, logged as `mark_failed_error`
      (`linkId`, `error`), and gives `false`. The `status = 'queued'` guard means a row a Workflow already moved to
      `processing`, `done` or `failed` is not touched.
  - `src/index.ts`:
    - `queue()`: a message is on its last delivery when `message.attempts > QUEUE_MAX_RETRIES` (attempts start at 1,
      so with `max_retries: 3` the 4th delivery is the last). When such a message fails (its `createBatch` entry has an
      unexpected error code, or the whole `createBatch` call throws), the consumer first calls
      `markQueuedLinkFailed(env.DB, linkId, 'delivery_failed: <reason>')` and logs `link_dead_lettered`
      (`linkId`, `attempts`), then retries as today (`message.retry` or `batch.retryAll`), so the message still moves
      to `stash-links-dlq` and stays there for inspection and replay (PRD 6.2). Earlier deliveries do not touch D1.
      The marking runs before the retry call, and a D1 error there does not stop the retry.
    - `addLink()`: the insert stays `INSERT ... ON CONFLICT(url) DO NOTHING`. When it changes nothing, a second
      statement re-queues a failed link:
      `UPDATE links SET id = ?, status = 'queued', error = NULL, title = NULL, summary = NULL, screenshot_key = NULL, created_at = ? WHERE url = ? AND status = 'failed'`
      with a fresh `crypto.randomUUID()`. If it changed the row, `queueLink(env, newId, url)` runs and the answer is
      200 with the (now `queued`) link, as for any URL that was already saved (PRD 9: 200 `{ link }` already saved);
      it logs `link_requeued` (`linkId`). A link in any other status answers 200 unchanged, as today.
      The row gets a **new id** because the Workflow instance id is the link id and a finished instance keeps its id
      (see Docs brief); a re-used id would make `createBatch` answer "already exists" and the message would be acked
      without any work. The new `created_at` puts the link at the top of the list, so the user sees it move again.
    - `queueLink()`: its catch calls `markQueuedLinkFailed` instead of its own `UPDATE`, so a failing `UPDATE` no
      longer turns the save into a 500. If the mark fails, the answer is still 201 (or 200 for a re-queue) with the
      row as D1 has it (`queued`), and `mark_failed_error` is logged.
  - `src/turnstile.ts`: `SITEVERIFY_TIMEOUT_MS = 5000` (exported); the fetch gets
    `signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS)`. A timeout rejects the fetch; the existing `catch` logs
    `siteverify_error` and returns false, so the answer is 403 `bot_check_failed`. Doc comment names the timeout.
  - `public/bot-check.js` (new, ES module, no DOM code, JSDoc types like `reply.js`):
    - `readBotToken(ts)` takes the Turnstile global (`globalThis.turnstile`, which is `undefined` when the script did
      not load) and returns `{ ok: true, token }`, or `{ ok: false, message: BOT_CHECK_NOT_LOADED }` when `ts` is
      missing, has no `getResponse`, or `getResponse()` throws.
    - `BOT_CHECK_NOT_LOADED = 'The bot check did not load. Reload the page and try again.'` (exported).
    - `resetBotCheck(ts)` calls `ts.reset()` when it exists and swallows an error, so the `finally` in `saveLink` can
      not throw either.
  - `public/app.js`: `saveLink` calls `readBotToken(globalThis.turnstile)` before the fetch; when it is not ok it
    shows the message (with `textContent`) and sends nothing; `finally` calls `resetBotCheck(globalThis.turnstile)`.
    "Could not reach the server." stays for a real network error only.
  - `src/fetch-page.ts`: the doc comments of `isBlockedHost` and `fetchPage` state the limit: names are not resolved,
    so a DNS name that resolves to a private address passes this check; today the deployed runtime refuses such a
    fetch (error 1016), and locally nothing does. They also say what to do the day the Worker gets private network
    reach (Workers VPC, see Docs brief): resolve the name first (DoH) and run `isBlockedHost` on every resolved address
    before each hop, and never send page fetches through a `vpc_networks` or `vpc_services` binding. No behaviour
    change.
  - PROGRESS.md: decisions log lines (below); a "fu2" line under 6c listing the five fixes; demo script unchanged.
- **Request flow:** `POST /api/links` for a URL whose row is `failed` now re-queues it (200, `queued`); all other
  answers are unchanged.
- **Workflow steps:** unchanged.
- **Decisions and the alternative considered** (these go to the decisions log):
  - **Last delivery marks the row, the DLQ keeps the message (#23):** on the delivery with `attempts > max_retries`
    a failing message marks its `queued` row `failed` (`delivery_failed: ...`) and is still retried, so it lands in
    `stash-links-dlq` for inspection and replay. Alternative: a consumer on `stash-links-dlq` that marks the rows,
    which also covers a crashed consumer but takes the messages out of the DLQ.
  - **Re-saving a `failed` link queues it again under a new id (#23):** answers 200 like any saved URL. A new id,
    because Workflow instance ids stay taken for the retention period after the instance ends. Alternatives: keep the
    id and `restart()` the old instance (the consumer would have to tell a re-save from a repeated delivery, and a
    link failed by a queue send has no instance), or an `attempt` column for the Workflow id (a migration).
  - **Siteverify times out after 5 s (#23):** `AbortSignal.timeout(5000)`; a timeout is a failed bot check (403), not
    a hanging save. Alternative: no timeout, the save waits as long as the runtime lets the fetch run.
  - **The page checks that Turnstile loaded before it saves (#23):** a clear message instead of "Could not reach the
    server.". Alternative: send the save without a token and show the API's `bot_check_failed`.
  - **SSRF check stays name-only, the limit is written down (#23):** deployed Workers refuse names that resolve to
    private addresses; the day the Worker gets private network reach, resolve then check every address before each hop.
    Alternative: a DoH lookup now (one more outside call per hop, still open to DNS rebinding).

## Tests (written first)

| Acceptance criterion                                        | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DLQ: last delivery marks the row `failed`                   | `test/queue.test.ts`: a `queued` row (`insertLink`) and a fake `createBatch` that returns code `10001` for it, batch built with `attempts: 4` → the message is in `retryMessages`, the row is `failed` with `error` starting `delivery_failed`, `link_dead_lettered` is logged with its `linkId`                                                                                                                                                                                  |
| Earlier deliveries do not mark                              | same fake, `attempts: 3` → message retried, row still `queued`, no `link_dead_lettered`                                                                                                                                                                                                                                                                                                                                                                                           |
| Whole batch fails on the last delivery                      | fake `createBatch` rejects, two `queued` rows, `attempts: 4` → both rows `failed`, `retryBatch.retry` true, `explicitAcks` and `retryMessages` empty (no per-message call)                                                                                                                                                                                                                                                                                                        |
| Only `queued` rows are marked                               | a row set to `processing` (or `done`) before the last failed delivery stays as it was                                                                                                                                                                                                                                                                                                                                                                                             |
| A D1 error while marking does not stop the retry            | env whose `DB.prepare` throws for `UPDATE` (a small fake around the real D1, built by the test-writer) + `attempts: 4` + unexpected code → `handler.queue` resolves, the message is retried, `mark_failed_error` is logged                                                                                                                                                                                                                                                        |
| `QUEUE_MAX_RETRIES` matches the config                      | `test/config.test.ts`: the consumer's `max_retries` equals `QUEUE_MAX_RETRIES` imported from `src/link-status.ts`                                                                                                                                                                                                                                                                                                                                                                 |
| A `failed` link can be saved again                          | `test/links.test.ts`: first save with `send` rejecting → `failed`; second save of the same URL with `send` ok → 200, `link.status === 'queued'`, `link.error === null`, `link.id` differs from the first id, `send` called the second time with `{ linkId: <new id>, url }`, one row for the URL, `link_requeued` logged                                                                                                                                                          |
| Other statuses are not re-queued                            | a `done` row (`insertLink` then an `UPDATE` in the test) saved again → 200, unchanged, `send` not called; the existing "200 for an existing URL" test still passes for a `queued` row                                                                                                                                                                                                                                                                                             |
| A failing `UPDATE` in `queueLink`'s catch does not give 500 | `test/links.test.ts`: `send` rejects and the env's `DB.prepare` throws for `UPDATE` statements (fake around the real D1) → 201, `link.status === 'queued'`, `mark_failed_error` and `queue_send_failed` logged                                                                                                                                                                                                                                                                    |
| Siteverify has a 5 s timeout                                | `test/links.test.ts` (or new `test/turnstile.test.ts`): `SITEVERIFY_TIMEOUT_MS === 5000`; with `vi.spyOn(AbortSignal, 'timeout')` a save calls it with `5000`, and the siteverify fetch gets an `init.signal` that is an `AbortSignal`                                                                                                                                                                                                                                            |
| A timeout gives 403                                         | new siteverify mode `timeout` in `test/helpers.ts`: the fake rejects with `new DOMException('The operation was aborted due to timeout', 'TimeoutError')` → 403 `bot_check_failed`, nothing in D1, `siteverify_error` logged                                                                                                                                                                                                                                                       |
| Turnstile not loaded → clear message                        | `test/bot-check.test.ts` imports `../public/bot-check.js`: `readBotToken(undefined)` and `readBotToken({})` and `readBotToken({ getResponse() { throw new Error('x') } })` → `ok: false`, `message === BOT_CHECK_NOT_LOADED`, which mentions "bot check" and is not "Could not reach the server."; `readBotToken({ getResponse: () => 'tok' })` → `{ ok: true, token: 'tok' }`; `resetBotCheck(undefined)` and `resetBotCheck({ reset() { throw new Error('x') } })` do not throw |
| SSRF limit written down                                     | `test/fetch-page.test.ts`: `isBlockedHost('internal.example.com')` and `isBlockedHost('127.0.0.1.nip.io')` are false (names are not resolved, the documented limit); `fetchTitle('https://127.0.0.1.nip.io/')` with a fake page fetches it once and returns its title. Doc comment and decisions log: not tested (slice 6)                                                                                                                                                        |
| Check and tests pass                                        | `npm run check` and `npm test -- --run`                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Slices

- [x] 1. The test-writer writes the tests in the table above (new `test/bot-check.test.ts`; changes to
      `test/helpers.ts`, `test/queue.test.ts`, `test/links.test.ts`, `test/config.test.ts`,
      `test/fetch-page.test.ts`). Only `test/` is committed (`test: failing tests for #23`) while the tests fail.
      At this one commit `npm run check` may be red, because the tests import `src/link-status.ts`,
      `SITEVERIFY_TIMEOUT_MS` and `public/bot-check.js`, which do not exist yet (the accepted tests-first exception).
      The build goes straight on to slice 2 in the same session, so the session ends green.
- [x] 2. `src/link-status.ts` (`QUEUE_MAX_RETRIES`, `markQueuedLinkFailed`); `queueLink` uses it. Green: the
      config test and the "failing UPDATE does not give 500" test.
- [x] 3. `queue()` marks the row on the last failed delivery, then retries. Queue tests green.
- [x] 4. `addLink()` re-queues a `failed` link under a new id. Links tests green.
- [x] 5. `src/turnstile.ts` timeout; `public/bot-check.js` and `public/app.js`. Turnstile and bot-check tests green.
- [x] 6. `src/fetch-page.ts` doc comments (the SSRF limit); PROGRESS.md decisions log and the fu2 line under 6c.
      `npm run check` and `npm test -- --run` pass.
- [ ] 7. (manual) Ahmad, locally: `npm run dev`, block `challenges.cloudflare.com` in the browser's devtools (Network →
      block request domain), reload, save a link: the page says "The bot check did not load. Reload the page and try
      again." and nothing is saved. Unblock, reload, save: `Saved.`.

## Commands for Ahmad

No remote command: no new resource, no config change. CI deploys after the merge.

1. Locally (slice 7): with `challenges.cloudflare.com` blocked in devtools, a save shows "The bot check did not load.
   Reload the page and try again.".

## Risks and open questions

- The last-delivery mark does not cover a consumer that crashes or times out on its last delivery (no code runs);
  such a row stays `queued`. Rare, because `queue()` catches every error it expects. A DLQ consumer would cover it
  (see the decision's alternative).
- A row that stays `queued` (for example a failed mark after a failed queue send) can not be re-saved; only `failed`
  rows are re-queued. Re-queueing old `queued` rows (for example older than an hour) is left out of scope.
- A dead letter replayed by hand after the link was re-saved carries the old id; its Workflow updates no row (the
  `UPDATE ... WHERE id = ?` matches nothing). Harmless.
- PRD 6.2 and `docs/ARCHITECTURE_NOTES.md` say "after 3 failed deliveries"; with `max_retries: 3` it is 3 retries, so
  the 4th failed delivery. The behaviour (3 retries) is what the PRD means; the wording is left as is (PRD changes
  only on Ahmad's request) and listed as a follow-up in the pull request.
- The siteverify call is not retried (the docs suggest retries with `idempotency_key`); one 5 s attempt keeps the save
  fast. A retry is out of scope.
- `readBotToken` treats an empty token (script loaded, challenge not solved yet) as ok on purpose: the save goes out
  and the API answers `bot_check_failed`, as today. Only a script that did not load gets the new message.
- On a whole-batch failure the rows are marked with one `UPDATE` each (at most 10, `max_batch_size`), not one
  `env.DB.batch`; it runs only on the last delivery, so the simpler code wins.
- The bot-check message is checked in a unit test of `public/bot-check.js`; `app.js` itself is checked by hand
  (slice 7), as in #2.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Last delivery marks the row; no DLQ consumer.** Why: PRD 6.2 says dead letters stay in `stash-links-dlq` to be
   inspected and replayed; a DLQ consumer would take them out. Alternative: a DLQ consumer, which also covers a
   crashed last delivery.
2. **A re-saved `failed` link gets a new id and answers 200.** Why: Workflow ids stay taken after an instance ends,
   and PRD 9 says 200 for a URL that was already saved. Alternative: keep the id with an `attempt` column (migration),
   or answer 201.
3. **Only `failed` rows are re-queued**, not old `queued` ones. Why: the issue asks for `failed`; a time rule for
   `queued` rows is new scope. Alternative: also re-queue `queued` rows older than an hour.
4. **The page checks for the Turnstile global before saving** and sends nothing when it is missing. Alternative: send
   without a token and show `bot_check_failed`.
5. **The SSRF limit is documented, not changed.** Why: the issue asks for the limit to be written down; deployed
   Workers refuse names that resolve to private addresses. Alternative: a DoH lookup per hop now.
6. **Plan review suggestion 5 not taken** (one `env.DB.batch` for a whole-batch failure): one `UPDATE` per row, last
   delivery only. Alternative: the batch call.
7. **PRD wording "after 3 failed deliveries" left as is** (it is 3 retries, 4 deliveries): a PRD change is Ahmad's;
   it goes to the pull request's Follow-ups.
8. **Build: the queue consumer handles messages one after another** (`for ... of` with `await`, instead of
   `forEach`), so the last-delivery mark finishes before `retry()` is called. Why: the plan says the mark runs before
   the retry; a batch holds at most 10 messages and only last deliveries touch D1. Alternative: mark all failed
   messages with `Promise.all` first, then ack and retry.
9. **Build: the dead-letter reason is `delivery_failed: <code> <message>`** for a per-message error and
   `delivery_failed: <error>` for a thrown `createBatch`. Alternative: only the code.
10. **Build: `link_requeued` is logged before the queue send**, so a failed re-send logs `link_requeued` and then
    `queue_send_failed` (the row goes back to `failed`). Alternative: log it only after a successful send.
11. **Review: the code-review nit "re-save of a `failed` URL has no cool-down or attempt cap" is not fixed here.**
    Why: each save already needs a Turnstile token and is held to 20/min per IP, a new unique URL costs the same work,
    and a cool-down changes the re-save behaviour the issue asks for (needs a product decision). Alternative: a
    cool-down or attempt cap in `requeueFailedLink` now. Listed in the pull request's Follow-ups.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### plan-reviewer, 2026-12-21

Verdict: **PLAN OK**

All five criteria have a design element, tests and a slice; nothing outside the issue; no binding, no remote resource,
one `(manual)` slice. Tests are feasible offline: `public/reply.js` is already imported by `test/reply.test.ts`; a
D1 wrapper `{ prepare: (sql) => /^\s*UPDATE/i.test(sql) ? throw : env.DB.prepare(sql) }` cast to `D1Database` works
in the pool; the `init.signal` check works with the existing `mockFetch` spy (the second argument is recorded).

Must-fix: none.

Suggestions:

1. `markQueuedLinkFailed`: put `prepare` inside the `try`, not only `run()`: the planned fake throws in `prepare`
   on its own, so a `try` around `run()` alone would let the 500 through.
2. Re-queue `UPDATE`: also set `title`, `summary` and `screenshot_key` to NULL, so a row that failed after a partial
   run in later milestones does not show old data while it is queued again.
3. Siteverify test: also `vi.spyOn(AbortSignal, 'timeout')` and expect it to be called with `5000`. Checking for a
   signal that has not aborted does not prove the value.
4. `readBotToken`: an empty or `undefined` token (the widget loaded but is not solved yet) gives `ok: true` and then
   the API's `bot_check_failed`. Either show a "wait for the bot check" message or say in a risk line that this is how it is meant to work.
5. Whole-batch failure: mark the rows with one `env.DB.batch([...])` (at most 10 statements) rather than up to 10
   `UPDATE`s one after another. Optional.
6. Slice 1 leaves `npm run check` red (missing modules). The build session must go on past slice 1 in the same session,
   or the runner's green gate starts a FIX session.

Applied (wording, no re-review): 1 (Design, `markQueuedLinkFailed`), 2 (re-queue `UPDATE`), 3 (tests table), 4 (risk
line: an unsolved challenge still goes to the API, on purpose), 6 (slice 1). Not taken: 5, kept as one `UPDATE` per
row on the last delivery only (risk line).
