# Plan: [6c] Platform fixes: createBatch, dead letter queue, observability, structured logs (#2)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/2-platform-fixes
Spec: PRD.md section 6.2 (Processing, Queue consumer), section 11 (Reliability, Observability, Security)

## Goal

The queue consumer starts Workflows with one `createBatch()` call per batch. Messages that keep failing go to the dead
letter queue `stash-links-dlq`. Workers Logs, Traces and Issues are on, and the code writes structured JSON logs.
Six bugs already on `main` are fixed, each with a test: SSRF and no size cap in the title fetch, a 500 on a broken
siteverify reply, links stuck at `queued` or `processing`, and the form hanging on a reply that is not JSON.

## Docs brief

From the docs-researcher, December 2026.

**Workflows `createBatch()`**

- `env.PROCESS_LINK.createBatch({ instances: [{ id, params }] })` takes 1 to 100 entries and returns
  `{ created, errors: [{ index, id, code, message }] }`. The array form is deprecated. Needs Wrangler 4.148.0 or later
  (the repo has ^4.170). [workers-api](https://developers.cloudflare.com/workflows/build/workers-api/#createbatch),
  [changelog](https://developers.cloudflare.com/changelog/post/2026-10-08-create-batch-object-form/)
- A duplicate id does not throw: code `10405` means the id already exists, `10415` means it appears earlier in the same
  batch. An invalid id or option, and rate limiting (429), still throw. [workers-api](https://developers.cloudflare.com/workflows/build/workers-api/#createbatch)
- Documented consumer pattern: treat `10405`/`10415` as "already started", ack, and retry the batch when the call throws.
  `max_batch_size` (10 here) must stay at 100 or less so one call covers the batch.
  [trigger-from-webhook](https://developers.cloudflare.com/workflows/examples/trigger-from-webhook/)
- Not documented whether `introspectWorkflow()` sees instances made by `createBatch`; the repeated-delivery test shows it.
  [test-apis](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)

**Queues dead letter queue**

- Consumer key `"dead_letter_queue": "stash-links-dlq"`. A message moves there after `max_retries` failed deliveries
  (3, already set). [configure](https://developers.cloudflare.com/queues/configuration/configure-queues/),
  [DLQ](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)
- Deploy creates a missing DLQ, so creating it first through the MCP server is optional but makes it visible.
  REST: `POST /accounts/{account_id}/queues` with `{ "queue_name": "stash-links-dlq" }`; it must be in the same
  jurisdiction as `stash-links` (both default). [data-location](https://developers.cloudflare.com/queues/configuration/data-location/)
- A DLQ needs no consumer; messages stay 4 days. Workers Free has 24-hour retention; which limit wins is not documented.
  [pricing](https://developers.cloudflare.com/queues/platform/pricing/)

**Observability**

- `observability.enabled: true` alone turns on Logs only. Traces (`traces.enabled`, `head_sampling_rate`) and Issues
  (`issues.enabled`, Wrangler 4.134.0+) have their own keys; deploying without `issues` turns Issues off.
  [workers-logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/),
  [issues](https://developers.cloudflare.com/workers/observability/issues/),
  [best-practices](https://developers.cloudflare.com/workers/best-practices/)
- Free plan: 0.5 GB a day of ingestion shared by Logs, Traces and Issues, 7-day retention. Whether Issues is on Free is
  not confirmed. [pricing](https://developers.cloudflare.com/observability/pricing/)
- Structured logs: `console.log(JSON.stringify({...}))` gives indexed fields; use `console.warn`/`console.error` for
  severity; never log `env` or secrets. [workers-logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#logging-structured-json-objects)
- In a Workflow, code outside `step.do` can run more than once (replay), so logs belong inside steps.
  [rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)

**Outbound fetch and SSRF**

- Deployed Workers already refuse private, loopback and link-local IP literals (403, error 1003) and hostnames that
  resolve to them (530, error 1016). Locally this protection is not active. [fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections)
- `node:dns` would resolve names, but needs `nodejs_compat`, which production does not have (6b plan).
  [node dns](https://developers.cloudflare.com/workers/runtime-apis/nodejs/dns/)
- `redirect: 'manual'` returns the 3xx with a readable `Location`; following hops yourself is how to check each one.
  [request](https://developers.cloudflare.com/workers/runtime-apis/request/#redirect-handling)
- Cap a body by reading `body.getReader()`, counting `byteLength`, and calling `reader.cancel()` past the limit; do not
  trust `Content-Length`. [limits](https://developers.cloudflare.com/workers/platform/limits/)

**Workflow steps and tests**

- `step.do` defaults: `retries: { limit: 5, delay: 10000, backoff: 'exponential' }`, timeout 10 minutes. A step in a
  `catch` that runs out of retries ends the instance `errored`. [sleeping-and-retrying](https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/)
- `mockStepError({ name }, error, times)` fails only the first `times` attempts; `disableRetryDelays()` removes the
  waits. [test-apis](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)

## Design

- **Bindings to add to `wrangler.jsonc`:** no new binding. Changes:
  - consumer: `"dead_letter_queue": "stash-links-dlq"` (keeps `max_retries: 3`);
  - `observability`: `{ "enabled": true, "logs": { "enabled": true, "invocation_logs": true }, "traces": { "enabled": true, "head_sampling_rate": 0.1 }, "issues": { "enabled": true } }`;
  - then `npx wrangler types` (rule 5; no change in types expected).
- **Files to add or change:**
  - `src/log.ts` (new): `log(level, event, fields)` writes one line `JSON.stringify({ level, event, ...fields })` with
    `console.log`, `console.warn` or `console.error`. `fields` is typed `Record<string, string | number | boolean | null>`,
    so `env`, a binding or a whole object cannot be passed. Doc comment says: never log secrets, tokens or `env`.
  - `src/fetch-page.ts` (new): `isBlockedHost(hostname)` and `fetchPage(url)`.
    - `isBlockedHost` is true for `localhost` and `*.localhost` (also with a trailing dot), and for IP literals in
      `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `198.18/15`, `224/4` and
      above (multicast, reserved, `255.255.255.255`), `::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, NAT64
      `64:ff9b::/96`, and IPv4-mapped IPv6 of the IPv4 ranges. The WHATWG `URL` parser turns `2130706433` or `0x7f.1`
      into `127.0.0.1`, and `[::ffff:127.0.0.1]` into `[::ffff:7f00:1]`, so the check runs on `url.hostname` and decodes
      the hex form of IPv4-mapped and NAT64 addresses (last 32 bits) before checking the IPv4 ranges. IPv6 hostnames
      come in brackets (`[::1]`).
    - `fetchPage(url)` fetches with `redirect: 'manual'` and the `StashBot/1.0` user agent, follows at most 5
      redirects itself (relative `Location` resolved against the current URL), and checks protocol (`http`/`https`)
      and `isBlockedHost` before every hop. A blocked address or too many redirects throws `NonRetryableError`
      (`blocked_address`, `too_many_redirects`). 4xx stays a `NonRetryableError`, 5xx a normal `Error` (as today).
      The body is read with a reader up to 512 KB (`MAX_PAGE_BYTES = 512 * 1024`): as soon as the total reaches the
      cap, the last chunk is cut to the cap, the reader is cancelled, and the text so far is used (truncate, not
      fail). So no more than the cap is decoded, and no chunk is read after the cap is reached. The decoder is flushed
      once at the end (`decoder.decode()`), so a multi-byte character cut at the cap is not lost. Decoded with `TextDecoder` in stream mode. The body of a
      redirect or error response is cancelled before the next hop or the throw.
  - `src/process-link.ts`: `fetchTitle` uses `fetchPage` and is exported for tests. `mark failed` gets explicit
    retries (`{ retries: { limit: 5, delay: '2 seconds', backoff: 'exponential' }, timeout: '30 seconds' }`). `log()`
    calls go inside the `mark done` and `mark failed` steps (`link_done`, `link_failed` with `linkId` and `error`).
    A step that retries logs again; that repeat is accepted (one line per attempt), and logs outside steps are avoided
    because a replay would repeat them without an attempt behind them.
  - `src/turnstile.ts`: the `fetch` and `res.json()` are in a `try`; a network error, a reply that is not JSON or a
    reply without `success: true` returns false (so 403 `bot_check_failed`) and logs `siteverify_error` (no token, no
    secret).
  - `src/index.ts`:
    - `queue()`: one `createBatch({ instances })` for the whole batch. Errors are matched to messages by
      `errors[].index`. Codes `10405`/`10415` count as already started. A message with any other error code is
      `retry()`d and logged; all others are `ack()`ed. If `createBatch` throws (for example 429, the creation rate
      limit), it logs `workflow_batch_failed` and calls `batch.retryAll({ delaySeconds })` with a backoff from the
      highest `message.attempts` (30 s × 2^(attempts−1), at most 300 s), as in the docs example. After 3 failed
      deliveries the messages go to the DLQ. The `create` + `get` workaround is removed.
    - `addLink()`: `LINKS_QUEUE.send` in a `try`; on failure the new row is updated to `status = 'failed'`,
      `error = 'queue_send_failed: <message>'` (bound parameters), logged as `queue_send_failed`, and the answer stays
      201 with the (now failed) link. Logs `link_saved`, `rate_limited`, `bot_check_failed`.
  - `public/reply.js` (new, ES module): `readReply(res)` returns `{ ok, data, message }`. It reads the body as text,
    parses JSON in a `try`; a body that is not JSON gives `ok: false` and `message: 'Unexpected reply from the server (HTTP <status>)'`.
    No DOM code, so a test can import it. JSDoc types on `readReply` (`@param {Response}`, `@returns`), so the test does
    not get `any` values.
  - `public/app.js` (new, ES module): the page script moved out of `index.html`, using `readReply` for both the save
    and the list. A network error (`fetch` throws) also shows an error. `turnstile.reset()` runs in `finally`. Text is
    set with `textContent` only.
  - `public/index.html`: `<script type="module" src="/app.js"></script>` instead of the inline script.
  - `test/`: see the tests table. `test/helpers.ts` gets siteverify variants (network error, not JSON) and a page
    fake for the fetch spy (status, headers, body), written by the test-writer. A new `test/raw.d.ts`
    with no imports declares `module '*?raw'` (default export `string`) for the config test (`test/env.d.ts` is a
    module, so a wildcard declaration there would not work). The config test parses JSONC with a small scanner that
    copies `"..."` strings (with `\` escapes) unchanged and, only outside strings, drops `//` and `/* */` comments and
    trailing commas (a `,` followed by whitespace and `]` or `}`). A plain regex would break on `"/api/*"` in `run_worker_first` and on the `https://` links in
    comments. A guard assertion checks that `assets.run_worker_first` is still `["/api/*"]` and `d1_databases` has an
    entry, so a broken strip fails clearly.
  - PROGRESS.md: decisions log lines (below), 6c section done, demo script line on logs and traces.
- **Request flow:** unchanged, except that a failed queue send now ends with a `failed` row instead of a `queued` one.
- **Workflow steps:** unchanged names and order (`mark processing`, `fetch title`, `mark done`, `mark failed` in the
  `catch`). `fetch title` still calls one outside service (the page, including its redirects); its result is a
  title of at most 200 characters.
- **Decisions and the alternative considered** (these go to the decisions log):
  - **`createBatch` object form, duplicates by error code:** one call per batch, no extra `get`; a message with an
    unexpected error code is retried on its own. Alternative: `create` + `get` per message (the old workaround, one or
    two calls per message), or the deprecated array form, which hides duplicates silently.
  - **A thrown `createBatch` retries the batch with a delay** (`retryAll({ delaySeconds })`, backoff by attempts), as
    in the docs example: a 429 from the creation rate limit gets time to clear before the 3 deliveries are used up.
    Alternative: rethrow (the old behaviour), which retries at once and can send the batch to the DLQ quickly.
  - **SSRF check in the app for IP literals and `localhost` on every hop, no DNS lookup:** deployed Workers already
    refuse hostnames that resolve to private addresses (error 1016), and `node:dns` would need `nodejs_compat`.
    Alternative: a DoH lookup to 1.1.1.1 before each hop (one more outside call per hop, still open to DNS rebinding).
  - **512 KB cap truncates, not fails:** the `<title>` is near the top; a big page still gets a title.
    Alternative: fail the link when the page is larger.
  - **A failed queue send answers 201 with a `failed` link:** the row exists, and the page shows why. Alternative:
    remove the row and answer 503, so the user can try again (a re-save of a `failed` link is a follow-up).
  - **Page script as ES modules in `public/`:** `readReply` can be unit tested in the Workers test pool without a DOM.
    Alternative: keep the inline script and test it only by hand.
  - **`log()` takes only primitive fields:** the type system stops `env` or an object with secrets from being logged.
  - **Traces at 10% (`head_sampling_rate: 0.1`):** enough to show a trace in the demo while keeping the Free plan's
    0.5 GB a day. Alternative: 100% while traffic is tiny.

## Tests (written first)

| Acceptance criterion                                    | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createBatch()`, no create + get, repeated delivery     | `test/queue.test.ts`: the existing start and repeated-delivery tests still pass (acked, none retried, one instance; if `introspectWorkflow` misses batch-created instances, check `env.PROCESS_LINK.get(id)` instead). New: a batch of two messages starts two instances with one call. Fake `PROCESS_LINK` with only `createBatch` (no `create`/`get`): called once with both ids                                                                                                                                                                                                                                                                                                                                                                                                             |
| Unexpected `createBatch` error code                     | `test/queue.test.ts`: fake `createBatch` returns `errors: [{ index: 0, id, code: 10001, message }]` for one of two messages → that message is in `retryMessages`, the other in `explicitAcks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Duplicate codes are not errors                          | `test/queue.test.ts`: fake `createBatch` returns codes `10405` and `10415` → both messages acked, none retried                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| A thrown `createBatch` retries the batch                | `test/queue.test.ts` (adapted retry test): fake `createBatch` rejects → `handler.queue` resolves, `explicitAcks` is empty, `retryBatch.retry` is true; the delay is checked with `vi.spyOn(batch, 'retryAll')` → `toHaveBeenCalledWith({ delaySeconds: 30 })` for `attempts: 1` and 60 for `attempts: 2` (`makeBatch` takes `attempts`). The test pool does not record `delaySeconds` in `getQueueResult`, so it is not asserted there                                                                                                                                                                                                                                                                                                                                                         |
| DLQ configured                                          | `test/config.test.ts`: reads `wrangler.jsonc` as text (imported with `?raw`) and checks the consumer has `"dead_letter_queue": "stash-links-dlq"` and `max_retries: 3`. Remote queue: slice 7 (MCP)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Logs, Traces, Issues on                                 | `test/config.test.ts`: `observability.logs.enabled`, `traces.enabled` with `head_sampling_rate` between 0 and 1, and `issues.enabled` are true (parsed with the string-aware JSONC scanner described in Design; guard: `run_worker_first` is `["/api/*"]`). If `?raw` cannot import `../wrangler.jsonc` in the Workers pool, record it in AI_NOTES.md and use the fallback: the build stage (not the test-writer, who edits only `test/`) adds a binding `WRANGLER_JSONC: readFileSync('./wrangler.jsonc', 'utf8')` to `miniflare.bindings` in `vitest.config.mts`, declares it on `Cloudflare.Env` in `test/env.d.ts`, and the test reads `env.WRANGLER_JSONC`; do not drop the test                                                                                                          |
| `log()` writes structured JSON, never secrets or `env`  | `test/log.test.ts`: `log('info', 'x', { a: 1 })` calls `console.log` once with a string that parses to `{ level: 'info', event: 'x', a: 1 }`; `warn` → `console.warn`, `error` → `console.error`. `test/links.test.ts`: after a save, every console call's text contains no `test-secret` and no token value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `log()` used in handlers and the Workflow               | `test/links.test.ts`: a save logs `link_saved`; `test/queue.test.ts`: a retried message logs an error event; `test/process-link.test.ts`: a failed link logs `link_failed` with its `linkId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SSRF: private, loopback, link-local, also on a redirect | `test/fetch-page.test.ts`: `isBlockedHost` is true for `localhost`, `a.localhost`, `127.0.0.1`, `10.1.2.3`, `172.16.0.1`, `192.168.1.1`, `169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `[::1]`, `[fe80::1]`, `[fd00::1]`, `[::ffff:7f00:1]`, `[::ffff:a9fe:a9fe]`, `[64:ff9b::a00:1]`, `localhost.`, `198.18.0.1`, `224.0.0.1`, `255.255.255.255`, and false for `example.com`, `8.8.8.8`, `172.32.0.1`, `[2606:4700::1111]`; `fetchTitle('http://2130706433/')` and `fetchTitle('http://[::ffff:127.0.0.1]/')` reject without a fetch; a page that redirects to `http://169.254.169.254/` rejects with `NonRetryableError` after exactly one fetch; a redirect to `ftp:` is refused; 6 redirects → `too_many_redirects`; a relative redirect to a public page is followed and returns its title |
| Reads at most 512 KB                                    | `test/fetch-page.test.ts`: a streamed body of 1 MB in 64 KB chunks, built as `new ReadableStream({ pull, cancel }, new CountQueuingStrategy({ highWaterMark: 0 }))` with each chunk made in `pull()` (so a chunk is handed out only when read), whose `<title>` is after byte 600 000 → title `null`, `pull` ran at most 9 times and `cancel` was called; a `<title>` in the first 1 KB of a 1 MB page is returned                                                                                                                                                                                                                                                                                                                                                                             |
| Siteverify network error or not JSON → 403              | `test/links.test.ts`: the fetch spy rejects for siteverify → 403 `bot_check_failed`, nothing in D1; siteverify answers `text/html` "oops" → 403; siteverify answers 500 with JSON `{}` → 403                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Failed queue send marks the link `failed`               | `test/links.test.ts`: fake `LINKS_QUEUE.send` rejects with `Error('queue down')` → 201, `link.status === 'failed'`, `link.error` contains `queue down`; the D1 row says the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mark failed` with its own retries                      | `test/process-link.test.ts`: `fetch title` fails and `mark failed` fails once (`mockStepError(..., 1)`, `disableRetryDelays()`) → the row ends `failed` with `error` set and the instance `complete`. The existing done and failed tests still pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Form shows an error on a reply that is not JSON         | `test/reply.test.ts` imports `../public/reply.js`: `new Response('<html>502</html>', { status: 502 })` → `ok: false`, message mentions `502`; JSON `{ error: 'bad_url' }` with 400 → `ok: false`, message `Error: bad_url`; JSON 201 → `ok: true` with `data.link`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Decisions log updated                                   | not tested: slice 8                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Outside calls mocked; check and tests pass              | every test: the fetch spy answers siteverify or the fake page, any other URL throws; `npm test -- --run` and `npm run check` pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Slices

- [x] 1. The test-writer writes the tests in the table above (new files `test/log.test.ts`, `test/fetch-page.test.ts`,
      `test/config.test.ts`, `test/reply.test.ts`, `test/raw.d.ts`; changes to `test/helpers.ts`, `test/queue.test.ts`,
      `test/links.test.ts`, `test/process-link.test.ts`). Only `test/` is committed (`test: failing tests for #2`),
      while the tests fail. At this one commit the type-checked ESLint run in `npm run check` may also be red (`tsc`
      uses the root `tsconfig.json`, which excludes `test/`), because the tests import modules that do not exist yet
      (`src/log.ts`, `src/fetch-page.ts`, the exported `fetchTitle`, `public/reply.js`); this is the accepted
      tests-first exception. From slice 2 on, check is green.
- [x] 2. First, skeletons of every new module so the imports resolve: `src/log.ts`, `src/fetch-page.ts` (with
      `isBlockedHost`, `fetchPage`, `MAX_PAGE_BYTES`), `fetchTitle` exported from `src/process-link.ts`,
      `public/reply.js`. Then `log()` and its use in `addLink`, `queue()` and the Workflow steps. Green after this
      slice: `test/log.test.ts`, the `link_saved` and no-secret tests in `test/links.test.ts`, the `link_failed` test
      in `test/process-link.test.ts`; the queue log test goes green in slice 3. `npm run check` green. If the console spy does not see the log call made inside the Workflow, the test checks the
      D1 row instead and the build notes it in AI_NOTES.md.
- [x] 3. Queue consumer on `createBatch()`; the workaround is removed. Batch-level `retryAll` and per-message
      `ack()`/`retry()` are never both called in one run. Queue tests green.
- [x] 4. `fetchPage`: SSRF check on every hop, manual redirects, 512 KB cap; `fetchTitle` uses it. Fetch-page tests green.
- [x] 5. Siteverify errors give 403; a failed queue send marks the link failed; `mark failed` with explicit retries.
      Links and Workflow tests green.
- [x] 6. `public/reply.js` and `public/app.js`; `index.html` loads the module. Reply test green. With `npm run dev`
      running, `curl http://localhost:8787/app.js` and `curl http://localhost:8787/reply.js` return the scripts and
      `curl http://localhost:8787/` contains `src="/app.js"`; then stop the dev server. If the runner guard blocks
      the dev server or `curl`, this check moves into manual slice 9.
- [x] 7. `wrangler.jsonc`: `dead_letter_queue` and the `observability` block; `npx wrangler types`. Config test green.
      Remote DLQ with the Cloudflare MCP server, one request per call: `GET /accounts/${accountId}/queues`; if
      `stash-links-dlq` is missing, `POST /accounts/${accountId}/queues` with `{ queue_name: 'stash-links-dlq' }`.
      Record the queue id in this plan and in PROGRESS.md "Commands for Ahmad" (done).
- [x] 8. PROGRESS.md: decisions log lines from Design, 6c section marked done, milestone table, demo script step
      (Workers Logs with a JSON line, a trace). README if it lists features. `npm run check` and `npm test -- --run` pass.
- [ ] 9. (manual) Ahmad, locally: `npm run dev`, open the page, save a link (the form shows `Saved.` and the list
      updates); with the dev server stopped, a save shows an error message instead of hanging. If slice 6 could not
      run its checks: `curl http://localhost:8787/app.js` and `curl http://localhost:8787/reply.js` return the
      scripts, and `curl http://localhost:8787/` contains `src="/app.js"`.
- [ ] 10. (manual) Ahmad, after the CI deploy: in the dashboard (Workers → stash-edge → Observability) check that a save
      writes JSON log lines, that Traces and Issues are on, and that `stash-links-dlq` shows under Queues. If the deploy
      rejects `issues` or `traces` on Workers Free, note it and remove the key in a follow-up.

## Commands for Ahmad

No remote command for Ahmad before the merge: the build stage creates `stash-links-dlq` through the Cloudflare MCP
server (slice 7), and the CI `deploy` job deploys the new config after the merge.

0. Locally (slice 9): `npm run dev`, save a link in the page; stop the dev server and save again, an error shows.
1. After the first deploy with this change: Workers & Pages → stash-edge → Observability: save a link and check the JSON
   log lines (`link_saved`, `link_done`), one trace, and that Issues is on. Queues → `stash-links-dlq` exists.
2. To look at or replay dead letters later: Queues → `stash-links-dlq` → Messages (list, then re-send to
   `stash-links` by hand). Messages stay at most 24 hours on Workers Free.

## Risks and open questions

- `createBatch` duplicate codes, and whether `introspectWorkflow` sees batch-created instances, are not proven locally.
  The repeated-delivery test shows it; if the local runtime throws on a duplicate instead, record it in AI_NOTES.md and
  treat that error the same way.
- Issues on Workers Free is not confirmed. If the deploy rejects it, slice 10 notes it and a follow-up removes the key.
- DLQ retention on Free is 24 hours, not 4 days; "inspect and replay" has to happen within a day.
- The SSRF check does not resolve DNS locally; a hostname that resolves to a private address is refused only by the
  deployed runtime. Recorded as a decision.
- A link marked `failed` because the queue send failed cannot be saved again (the URL is unique). Follow-up: let a
  re-save of a `failed` link queue it again.
- Moving the page script to `public/app.js` changes how the page loads; checked with `curl` in slice 6 and by hand in slice 9.
- The open questions are settled under Auto-decisions.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **No DNS lookup in the SSRF check** (literals and `localhost` only, on every redirect hop). Why: the deployed runtime
   already refuses names that resolve to private addresses, and `node:dns` needs `nodejs_compat`. Alternative: DoH to
   1.1.1.1 per hop.
2. **A failed queue send answers 201 with the link `failed`.** Why: the row exists and the reason is visible; no
   delete needed. Alternative: remove the row and answer 503.
3. **The 512 KB cap truncates the page** instead of failing the link. Alternative: fail with `page_too_large`.
4. **A thrown `createBatch` calls `batch.retryAll({ delaySeconds })`** with a backoff by attempts (plan-reviewer
   suggestion, docs example). Alternative: rethrow as today, which retries at once.
5. **Page script moved to ES modules `public/app.js` and `public/reply.js`** so the non-JSON case has an automated
   test. Alternative: keep it inline and check by hand.
6. **Traces sampled at 10%.** Alternative: 100% while traffic is tiny.
7. **The PRD's "skips ids that already exist" is kept as written:** with the object form, existing ids come back as
   error codes and nothing throws, so the behaviour the PRD describes holds. No PRD change.
8. **Config checked by a test that reads `wrangler.jsonc`**, so the DLQ and observability criteria have an automated
   check. Alternative: check by hand only.
9. **Build: a `createBatch` entry with an unexpected code is logged as `workflow_create_failed`** (error level, with
   `linkId`, `code`, `error`); the plan named no event. Other events added beyond the plan: `link_done` (info),
   `link_failed` (warn), `rate_limited` and `bot_check_failed` (warn) with no fields, so no IP is logged.
   Alternative: log the IP on `rate_limited`, rejected as personal data.
10. **Build: a 3xx without `Location`** (for example 304) is treated as an error like a 4xx (NonRetryableError
    `HTTP 3xx`). Alternative: treat it as an empty page.
11. **Build: an IPv6 literal that does not parse counts as blocked**, and IPv4-compatible `::a.b.c.d` (first 96 bits
    zero) is blocked as a whole. Alternative: allow unparsable literals and let the runtime refuse them.
12. **Ship: a malformed redirect `Location` throws `NonRetryableError('bad_redirect')`** (reviewer suggestion, with a
    test). Alternative: let `new URL` throw a plain error, which the step retries for nothing.
13. **Ship: reviewer suggestions not taken in this change** go to Follow-ups in the pull request: a timeout on the
    siteverify fetch (older code) and a clearer message when the Turnstile script has not loaded.
14. **Ship: IPv6 deny by default** (security-guidance plugin finding, with tests): only global unicast `2000::/3`
    passes, minus 6to4 `2002::/16`, Teredo `2001::/32` and documentation `2001:db8::/32`; IPv4-mapped and NAT64
    `64:ff9b::/96` are decided by their IPv4 address. IPv4 also blocks `192.0.0.0/24` and the documentation ranges.
    Alternative: the blocklist of named IPv6 ranges, which let transition prefixes carry a private IPv4. The plugin's
    other point, a DNS lookup before each hop, stays as Auto-decision 1.
15. **Ship: `test/zz-probe.test.ts` is listed in `.gitignore`** so the untracked probe leftover does not count as an
    uncommitted change (the runner guard blocks `rm` and `git clean`). Ahmad: `rm test/zz-probe.test.ts` and remove
    the line from `.gitignore`. Alternative: commit the skipped placeholder test.

## Build notes

- Remote DLQ (slice 7, Cloudflare MCP, 2026-12-20): `GET /accounts/{id}/queues` showed only `stash-links`; `POST`
  created `stash-links-dlq`, queue id `5ec54a0fe31940ba874936dfed794570`, `message_retention_period` 86400 s (24 hours,
  as the Free plan risk says). Recorded in PROGRESS.md "Commands for Ahmad".
- `?raw` imports `wrangler.jsonc` in the Workers test pool, so the `WRANGLER_JSONC` fallback was not needed; the console
  spy sees `log()` calls inside Workflow steps, so the D1-row fallback was not needed either.
- Slice 6 checked with `npx wrangler dev`: `/app.js` and `/reply.js` answer 200 `text/javascript`, and `/` contains
  `src="/app.js"`.
- `test/zz-probe.test.ts` is an untracked, skipped leftover from the test-writer's probe; the runner guard blocks `rm`.
  It is not committed. Ahmad: delete it (`rm test/zz-probe.test.ts`).
- The `uncaught exception ... page unreachable` lines in the test output come from miniflare when a test mocks a step
  error with `mockStepError`; all tests pass.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review 1 (plan-reviewer, 2026-12-20)

Verdict: **PLAN NEEDS CHANGES**

Must fix:

1. Slice 1 put stubs in `src/` and `public/` into the tests-first commit, which the test-writer (only `test/`),
   `/build-issue` and rule 6 do not allow. Commit only `test/`; create the module skeletons at the start of slice 2; say
   that check may be red at the test commit only.
2. IPv4-mapped IPv6 bypass: the URL parser turns `[::ffff:127.0.0.1]` into `[::ffff:7f00:1]`. Decode the hex form; test
   `[::ffff:7f00:1]`, `[::ffff:a9fe:a9fe]` and `fetchTitle('http://[::ffff:127.0.0.1]/')`.
3. Slice 6 had a check by hand (browser, Turnstile) an automated session cannot do. Move it to a `(manual)` slice.

Suggestions: `retryAll({ delaySeconds })` with backoff instead of rethrow; match `createBatch` errors by `index`; also
block `localhost.`, `198.18/15`, `224/4`, `255.255.255.255`, `64:ff9b::/96`; cancel bodies of redirect and error
responses; declare `*?raw` in `test/env.d.ts`; JSDoc types on `readReply`; fall back to the D1 row if the console spy
does not see the Workflow's log.

Applied: all three must-fix items and every suggestion (slices 1, 2, 6 and new manual slice 9; `isBlockedHost` design
and tests; `queue()` retry design, retry test and Auto-decision 4).

### Plan review 2 (plan-reviewer, 2026-12-20)

Verdict: **PLAN NEEDS CHANGES**

Review 1 must-fix items 1-3: resolved.

Must fix:

1. Retry test: in @cloudflare/vitest-plugin, `retryAll(options)` ignores its options and `getQueueResult()` returns
   `retryBatch: { retry }` only (test-internal.mjs, lines 758-797); `delaySeconds` is always undefined. Assert
   `retryBatch.retry === true` and check the delay with `vi.spyOn(batch, 'retryAll')` →
   `toHaveBeenCalledWith({ delaySeconds: 30 })` (60 for attempts 2), or unit-test an exported `retryDelaySeconds()`.

Suggestions: put `declare module '*?raw'` in its own file with no imports (env.d.ts is a module); strip `/* */` before
`//` in the config test; let `makeBatch` take `attempts`. Also: miniflare implements the `createBatch` object form
locally, so the repeated-delivery risk is small.

Applied: the must-fix item (spy on `retryAll`) and all suggestions (`test/raw.d.ts`, comment strip order, `makeBatch`
with `attempts`).

### Plan review 3 (plan-reviewer, 2026-12-20)

Verdict: **PLAN OK**

Review 1 must-fix 1-3 and review 2 must-fix 1: resolved. Every acceptance criterion has a design element, a test and a
slice; scope matches PRD 6.2 (Queue consumer) and 11. `worker-configuration.d.ts` already types the `createBatch`
object form and `errors[].index`; `QueueRetryOptions.delaySeconds` exists; `public/` is ignored by ESLint and
Prettier. A missing DLQ is created on deploy, so the MCP create in slice 7 is optional but harmless.

Must fix: none.

Suggestions: name the tests that go green in slice 2 (the queue log test needs slice 3); fix a chunk size for the
512 KB test; if `?raw` cannot import `wrangler.jsonc`, record it and check the config another way; if the guard blocks
`npm run dev` or `curl`, move slice 6's check to slice 9; accept repeated logs when `mark failed` retries.

### Plan review 2b (plan-reviewer, second reply to review 2, 2026-12-20)

Verdict: **PLAN NEEDS CHANGES**. Must fix: the "strip `/* */` first" suggestion breaks on `"run_worker_first": ["/api/*"]`
in `wrangler.jsonc` (the `/*` inside the string starts a fake comment). Use a strip that skips quoted strings, and
add a guard assertion on `run_worker_first` and `d1_databases`.

Applied after review 3: the string-aware JSONC scanner with a guard assertion (Design, tests table); all review 3
suggestions (slice 2 green list, 64 KB chunks with at most 9 handed out, `?raw` fallback through
`miniflare.bindings`, slice 6 fallback to slice 9, repeated logs accepted). Because the scanner changes the test design,
the plan was reviewed once more (review 4).

### Plan review 4 (plan-reviewer, 2026-12-20)

Verdict: **PLAN NEEDS CHANGES**

The JSONC scanner, slice 2's green list, slice 6's fallback and the accepted repeat logs are fine; review 2b is resolved.

Must fix:

1. 512 KB test: a default pull stream (`highWaterMark: 1`) hands out one chunk ahead of the reader, so "at most 9
   chunks" can fail for correct code. Build the test stream with `CountQueuingStrategy({ highWaterMark: 0 })` and chunks
   from `pull()`, and say in the design where the cap cuts off.

Suggestions: name the `miniflare.bindings` fallback (`WRANGLER_JSONC`, `readFileSync`, declared in `test/env.d.ts`,
changed by the build stage); spell out slice 6's `curl` checks in slice 9; the slice 1 note is about ESLint, not `tsc`
(root `tsconfig.json` excludes `test/`); strip trailing commas inside the scanner, outside strings.

Applied: the must-fix (test stream with `highWaterMark: 0`, chunks from `pull()`, `pull` at most 9 times, `cancel`
called; design: stop as soon as the total reaches the cap and cut the last chunk) and all suggestions.

### Plan review 5 (plan-reviewer, 2026-12-20)

Verdict: **PLAN OK**

Review 4's must-fix and suggestions are resolved. All 11 acceptance criteria have a design element, a test and a
slice; scope stays within PRD 6.2 (Queue consumer) and 11; the plan matches the current code; only the DLQ is created
remotely (MCP, GET then POST on queues); no remote `wrangler` command.

Must fix: none.

Suggestions (applied as wording): flush the `TextDecoder` once after the cut, so a multi-byte character split at the
cap is not lost; in slice 3, never call batch-level `retryAll` and per-message `ack()`/`retry()` in the same run.
"At most 9 pulls" stays (8 expected for correct code; 9 is the safe bound).
