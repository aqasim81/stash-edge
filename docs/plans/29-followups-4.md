# Plan: [fu4] Follow-ups from #4 (#29)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/29-followups-4
Spec: PRD.md sections 6.2 (processing steps, retries, 4xx not retried), 7 (link status: `done` includes a screenshot),
6.11 (`npm run check` in CI); plan `docs/plans/4-browser-run-r2.md` (Auto-decisions 3, 4, 7, 10, 14); pull request
#28, section Follow-ups (the full "Done" lines are there; the issue text is cut).

## Goal

Six small fixes found by the run of #4, each with a test: the decision that a failed screenshot still fails the link
is recorded and tested; a batch of links is paced so the Workflows stay within Browser Run's Free-plan rate limit;
the screenshot is taken of the page's checked final URL, after `read page`; host names are resolved (DoH) and every
address is checked before Browser Run is called; `npm run check` type-checks `test/` (and the two errors are fixed);
a link that ends `failed` leaves no R2 objects.

## Docs brief

From the docs-researcher, 2026-12-21.

**Browser Run limits and replies**

- Workers Free: 10 minutes of browser time a day, quick actions 1 request every 10 s. Workers Paid: no daily cap,
  30 quick-action requests per second. Over the limit: `429`, sometimes with `Retry-After`. Not documented: whether
  the limit is counted per account and at request start, and whether binding calls count like REST calls.
  [limits](https://developers.cloudflare.com/browser-run/limits/)
- `/markdown` returns an optional `meta` with `finalUrl` ("URL that served the response, after any redirects"),
  `status`, `title`, `headers` and `redirectChain[]` (`url`, `status`, `headers`). Every field is optional.
  [markdown API](https://developers.cloudflare.com/api/resources/browser_rendering/subresources/markdown/methods/create/)
- `/screenshot` documents no `meta` and no final-URL header; only `X-Browser-Ms-Used`.
  [pricing](https://developers.cloudflare.com/browser-run/pricing/)
- Both quick actions accept `rejectRequestPattern` (regex strings without delimiters, matched on the full request
  URL) and `rejectResourceTypes`. **Not documented:** whether a pattern applies to the main navigation and each
  redirect hop, so it is not relied on here.
  [markdown endpoint](https://developers.cloudflare.com/browser-run/quick-actions/markdown-endpoint/)
- **Not documented:** whether remote Browser Run can reach private addresses. Treat it as needing its own check:
  the URL and its DNS answers before the call, `meta.finalUrl` and `redirectChain` after.
  [outbound workers](https://developers.cloudflare.com/browser-run/features/outbound-workers/)

**Workflows**

- A sleeping instance (`step.sleep`, retry waits) is `waiting`, uses no CPU and does not count toward concurrency
  limits; a sleep is still a billed step. [limits](https://developers.cloudflare.com/workflows/reference/limits/),
  [pricing](https://developers.cloudflare.com/workflows/reference/pricing/)
- A per-Workflow `"concurrency": { "limit": N }` exists (Wrangler 4.127.0+, ignored in local dev, queues extra
  instances). Because a sleeping instance frees its slot, a limit of 1 does not keep two quick actions 10 s apart.
  [changelog](https://developers.cloudflare.com/changelog/post/2026-11-10-per-workflow-concurrency-limits/)

**Queues**

- `max_concurrency` limits concurrent consumer invocations (1 to 250); `max_batch_size` default 10, max 100.
  Workflows created by `createBatch` run under the Workflows limits, so `max_concurrency: 1` alone does not throttle
  Browser Run (inference). [configuration](https://developers.cloudflare.com/workers/wrangler/configuration/),
  [limits](https://developers.cloudflare.com/queues/platform/limits/)

**DNS over HTTPS**

- JSON API `https://cloudflare-dns.com/dns-query?name=<host>&type=A|AAAA`, header `accept: application/dns-json`:
  `Status` (0 = NOERROR, 3 = NXDOMAIN), `Answer[]` with `name`, `type` (1 = A, 28 = AAAA, 5 = CNAME), `TTL`,
  `data`. `Answer` can hold CNAME records, so filter on the type. The JSON format has no RFC and may change (a
  display change started 2026-07-28), so an answer that does not parse as an address fails closed.
  [dns-json](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/)
- Workers-native alternative: `node:dns` `promises.resolve4/resolve6` (DoH to 1.1.1.1, one subrequest; needs
  `nodejs_compat`). [node dns](https://developers.cloudflare.com/workers/runtime-apis/nodejs/dns/)
- Any such check is time-of-check only (DNS rebinding).

**Deployed Workers and private addresses**

- A deployed Worker's `fetch()` to a private IP literal is refused (403, error 1003); to a name that resolves to a
  private range, 530 (error 1016). So the fallback's plain `fetch` is protected in production.
  [fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections)

**R2:** `bucket.delete(key | key[])` takes up to 1000 keys and returns `void`. Missing keys through the binding are
not documented; a test covers it in Miniflare.
[workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)

**PRD note:** PRD 6.1 allows 20 saves a minute; Workers Free allows about 3 links a minute (two quick actions each).
Pacing makes a burst slow, not failed; PRD.md is not changed.

## Design

- **Bindings to add to `wrangler.jsonc`:** none. Queue consumers (production top level, `env.production`,
  `env.staging`) get `"max_concurrency": 1`. No remote resource is created (config only; CI deploys after the merge).
- **Workflow steps after this issue** (one outside service per step, every step safe to repeat, results a few KB):

  | #   | Step                                                     | Service          | Returns                     |
  | --- | -------------------------------------------------------- | ---------------- | --------------------------- |
  | 1   | `mark processing`                                        | D1               | nothing                     |
  | 2   | `wait for browser slot` (`step.sleep`, only if slot > 0) | none             | -                           |
  | 3   | `check address` (DoH of the URL's host)                  | DNS over HTTPS   | nothing                     |
  | 4   | `read page` (or the two fallback steps)                  | Browser Run (R2) | `{ title, text, finalUrl }` |
  | 5   | `check final address` (only if the final host differs)   | DNS over HTTPS   | nothing                     |
  | 6   | `pace browser run` (`step.sleep`, 10 s)                  | none             | -                           |
  | 7   | `screenshot` of `finalUrl`                               | Browser Run (R2) | the R2 key                  |
  | 8   | `mark done`                                              | D1               | nothing                     |
  | on  | failure: `mark failed`, then `remove objects`            | D1, then R2      | nothing                     |

- **Files to add or change, per follow-up:**
  1. **Failed screenshot (decision, no code):** the screenshot stays required, as PRD section 7 defines `done`. The
     decision goes to the PROGRESS.md decisions log; PRD.md already says it and is not changed. Test only.
  2. **Pacing (`src/index.ts`, `src/process-link.ts`, `wrangler.jsonc`):**
     - `queue()` passes each message's index in the batch as `slot` in the Workflow params
       (`{ linkId, url, slot: i }`); the Workflow params type becomes `LinkParams = LinkMessage & { slot?: number }`.
       The queue message body is unchanged.
     - The Workflow sleeps `slot × 30 s` in `wait for browser slot` before its first Browser Run step (no step when
       the slot is 0 or missing, so a single saved link is not delayed). A batch of 10 links then starts one link
       every 30 s, each with two quick actions 10 s or more apart.
     - `pace browser run`: `step.sleep` of 10 s between `read page` (or the fallback) and `screenshot`.
     - `max_concurrency: 1` on the three `stash-links*` consumers, so two consumer invocations never start their
       batches' slot 0 at the same moment. Staging matches production (the existing delivery-config test).
     - Constants `BROWSER_SLOT_SECONDS = 30` and `BROWSER_PACE = '10 seconds'` in `src/process-link.ts`, each with a
       doc comment naming the Free-plan limit.
  3. **Screenshot of the final URL (`src/browser-run.ts`, `src/fetch-page.ts`, `src/page-fallback.ts`,
     `src/process-link.ts`):**
     - The step order becomes read page, then screenshot (reverses #4's Auto-decision 3, which kept the PRD's list
       order). A 4xx site now costs no screenshot.
     - `readPage` returns `{ title, text, finalUrl }` (type `PageRead = PageText & { finalUrl: string }`).
     - Fallback: `fetchPage` returns `{ html, finalUrl }` (the last hop it fetched, already checked);
       `fetchPageHtml` returns `{ key, finalUrl }`; the Workflow carries that `finalUrl` past `convert page
(fallback)`, whose result stays `{ title, text }`.
     - `takeScreenshot(browser, bucket, linkId, finalUrl)` is called with the final URL, which `assertFetchable` and
       `check final address` have passed.
  4. **Resolved-address check (new `src/resolve-host.ts`, `src/browser-run.ts`):**
     - `assertPublicHost(hostname)`: the name is normalised first (lowercase, one trailing dot removed). An IP
       literal (`1.2.3.4` or `[::1]`) and `localhost` / `*.localhost` are decided by `isBlockedHost` alone, with no
       fetch. Any other name is resolved with DoH and every A/AAAA answer goes through `isBlockedHost`.
       - Exactly two requests, always both, in this order (the exact URLs the tests mock):
         `https://cloudflare-dns.com/dns-query?name=<host>&type=A` and
         `https://cloudflare-dns.com/dns-query?name=<host>&type=AAAA`, each with header
         `accept: application/dns-json`. `<host>` is the normalised name, put in with `encodeURIComponent`.
       - Per reply: HTTP not 200, a body that is not JSON, a network error, or `Status` other than 0 and 3 (for
         example 2 SERVFAIL): plain Error `dns_unavailable: <host> <detail>` (the step retries). `Status` 3
         (NXDOMAIN) or `Status` 0 with no `Answer`: no addresses from that reply. Answers of type 5 (CNAME) and other
         types are skipped; an answer of type 1 or 28 whose `data` is not an IP address fails closed with
         NonRetryableError `blocked_address: <host> bad answer`.
       - Combined: any address blocked: NonRetryableError `blocked_address: <host> resolves to <ip>`. No address
         from either reply (for example NXDOMAIN on both): NonRetryableError `dns_no_address: <host>`. A host with
         only an A answer (AAAA `Status` 0 and no `Answer`) passes, and the same for only AAAA.
       - Step config for `check address` and `check final address`: retries 3 from 2 s, exponential, timeout 15 s.
     - `isBlockedIpv4` / `isBlockedIpv6` stay in `src/fetch-page.ts`; `isBlockedHost` (already exported) is what
       `resolve-host.ts` uses, with the address in brackets for IPv6.
     - `readPage` no longer accepts a reply without `meta.finalUrl`: it throws NonRetryableError
       `browser_run_bad_reply: no finalUrl`, so the fallback (which checks every hop itself) runs.
     - `readPage` also runs `assertFetchable` on every `meta.redirectChain[].url` (by name; a malformed one is
       `browser_run_bad_reply`), so a redirect through a blocked host fails the link even when it ends on a public
       one.
     - The doc comments of `isBlockedHost` and `fetchPage` (the "Limit:" paragraphs) are updated: Browser Run URLs are
       now resolved; the fallback's intermediate hops are still checked by name only.
  5. **Type-check `test/` (`package.json`, `test/bot-check.test.ts`):** `check` becomes
     `tsc --noEmit && tsc -p test/tsconfig.json && eslint . && prettier --check .` (the test tsconfig inherits
     `noEmit`). `test/bot-check.test.ts:28-29` narrows the result before reading `message` (for example
     `expect(result).toEqual({ ok: false, message: BOT_CHECK_NOT_LOADED })`); the test-writer makes this change.
  6. **Remove objects of failed links (new `src/link-objects.ts`, `src/process-link.ts`):**
     `removeLinkObjects(bucket, linkId)` deletes `screenshots/<id>.jpg`, `pages/<id>.md` and `pages/<id>.html` in one
     `bucket.delete([...])` call (missing keys are fine). The step `remove objects` runs after `mark failed`
     (retries 3 from 2 s, timeout 30 s). If it still fails, the Workflow logs `objects_not_removed` (warn, with
     `linkId` and the error) and ends `complete`; the row is already `failed`, and `/api/screenshots/:id` serves only
     a `done` row's image.

- **Decisions and the alternative considered** (these go to the decisions log):
  - **A failed screenshot still fails the link (fu4, #29):** PRD section 7 defines `done` as including a screenshot;
    the pacing of this issue makes a 429 failure rare. Alternative: an optional screenshot (`screenshot_key` NULL
    and no image in the list), which changes PRD section 7.
  - **Read the page first, then screenshot its checked final URL (fu4, #29):** the screenshot no longer follows an
    unchecked redirect, and a 4xx site costs no screenshot. Alternative: a Puppeteer session with request
    interception (more browser time, a new dependency).
  - **Browser Run pacing: 30 s slots per batch position, 10 s between the two quick actions, `max_concurrency: 1`
    (fu4, #29):** a batch of 10 stays within 1 quick action per 10 s. Alternative: a Durable Object that hands out
    browser slots across batches (exact, but a new class and migration); the Workflow `concurrency.limit` (a
    sleeping instance frees its slot, so it does not keep calls 10 s apart); or Workers Paid (30 per second).
  - **Host names are resolved with DoH before each Browser Run step (fu4, #29):** catches a name that resolves to a
    private address (`127.0.0.1.nip.io`). Alternative: request interception in a Puppeteer session.
  - **Failed links leave no R2 objects (fu4, #29):** a separate `remove objects` step after `mark failed`.
    Alternative: a scheduled cleanup (a Cron Trigger and a query over failed links).

## Tests (written first)

| Acceptance criterion                                  | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. A failed screenshot fails the link (decision kept) | `test/process-link.test.ts`: the screenshot step fails with `new Error('browser_run_429: rate limited')` on every attempt (after its retries) while `read page` succeeded: the link ends `failed`, error contains `browser_run_429`, `screenshot_key` NULL, `title` NULL, and the fallback steps did not run. The existing `browser_run_422` screenshot case stays                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 1. The decision is recorded                           | `test/delivery-progress.test.ts`: the PROGRESS.md `## Decisions log` section has a line that holds `#29` and `screenshot` and `failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 2. Sleep between the two Browser Run steps            | `test/process-link.test.ts`: the shared `runLink` helper disables sleeps by name only (`m.disableSleeps([{ name: 'pace browser run' }, { name: 'wait for browser slot' }])`), never all sleeps, so a sleep under another name would block the run for 10 s or more and the test times out. A run ends `done` with the screenshot key, on the Browser Run path and on the fallback path. `src/process-link.ts` exports `BROWSER_PACE = '10 seconds'`; a test checks the value                                                                                                                                                                                                                                                                                                                 |
| 2. A batch is staggered                               | `test/queue.test.ts`: `queue()` with 3 messages calls `createBatch` with params `{ linkId, url, slot: 0 }`, `slot: 1`, `slot: 2` in message order. `test/process-link.test.ts`: a run with `slot: 2` ends `done` only because `wait for browser slot` is disabled by name (same helper); a run with `slot: 0` and one without `slot`, with **no** sleep disabled except `pace browser run`, end `done` (no slot sleep). `BROWSER_SLOT_SECONDS` is exported and is 30                                                                                                                                                                                                                                                                                                                         |
| 2. The config has the limit                           | `test/config.test.ts` / `test/delivery-config.test.ts`: every `stash-links*` consumer (top level, `env.production`, `env.staging`) has `max_concurrency: 1`; staging equals production                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 3. Screenshot after read page, of the final URL       | `test/process-link.test.ts`: `read page` mocked with `finalUrl: 'https://example.org/final'` → the `screenshot` step runs after it (`mark done` gets the key). `test/browser-run.test.ts`: `readPage` returns `finalUrl` from `meta.finalUrl`. A Workflow test that does **not** mock `screenshot` but mocks the `BROWSER` binding is not possible with step mocks; instead `takeScreenshot` is unit-tested with a fake binding: it sends the given URL as `url`                                                                                                                                                                                                                                                                                                                             |
| 3. A redirect to 127.0.0.1 produces no screenshot     | `test/browser-run.test.ts`: fake `BROWSER` whose `markdown` reply has `meta.finalUrl: 'http://127.0.0.1/admin'` → `readPage` throws `blocked_address`. `test/process-link.test.ts`: `read page` fails with `NonRetryableError('blocked_address: 127.0.0.1')` → link `failed`, the `screenshot` step never ran (its mock result is never returned) and `env.SCREENSHOTS.get('screenshots/<id>.jpg')` is null                                                                                                                                                                                                                                                                                                                                                                                  |
| 3. Fallback carries the final URL                     | `test/fetch-page.test.ts`: `fetchPage` returns `{ html, finalUrl }`, `finalUrl` being the last hop after redirects. `test/page-fallback.test.ts`: `fetchPageHtml` returns `{ key: 'pages/<id>.html', finalUrl }`. `test/process-link.test.ts`: the fallback cases still end `done` with the fallback title, `fetch page (fallback)` mocked as `{ key, finalUrl }`                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 4. A name that resolves to a private address          | new `test/resolve-host.test.ts` (DoH mocked with `mockFetch` pages keyed by the two exact URLs of the Design, A and AAAA): `127.0.0.1.nip.io` with an A answer `127.0.0.1` throws NonRetryableError `blocked_address`; an AAAA answer `::1` or `fd00::1` throws; public answers (`104.16.0.1`, `2606:4700::1`) pass; a CNAME then a public A passes; A only (AAAA `Status` 0, no `Answer`) passes; NXDOMAIN on both (`Status` 3) throws NonRetryableError `dns_no_address`; `Status` 2 throws a plain Error `dns_unavailable`; DoH HTTP 503 throws a plain Error `dns_unavailable`; an A answer with `data` `not-an-ip` throws `blocked_address`; `Example.COM.` queries `name=example.com`; both requests carry `accept: application/dns-json`; an IP literal and `localhost` make no fetch |
| 4. The Workflow checks before Browser Run             | `test/process-link.test.ts`: `check address` fails with `NonRetryableError('blocked_address: a.test resolves to 10.0.0.1')` → link `failed`, `read page` and `screenshot` never ran. `check final address` runs when the final host differs and is skipped when it is the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 4. A reply without `meta.finalUrl` is refused         | `test/browser-run.test.ts`: a `markdown` reply without `meta.finalUrl` throws NonRetryableError `browser_run_bad_reply: no finalUrl` and saves nothing to R2; a reply whose `meta.redirectChain` has `http://10.0.0.1/` but a public `finalUrl` throws `blocked_address` and saves nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 5. `check` type-checks `test/`                        | `test/config.test.ts` (imports `../package.json`): `scripts.check` contains `tsc -p test/tsconfig.json`. `test/bot-check.test.ts` lines 28-29 narrowed; `npx tsc -p test/tsconfig.json` passes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 6. A failed link leaves no objects                    | `test/process-link.test.ts`: put `screenshots/<id>.jpg`, `pages/<id>.md` and `pages/<id>.html` in `env.SCREENSHOTS`, run a link whose `mark done` step fails for good (mocked error) → link `failed`, all three keys `get()` null. A failed link with no objects still ends `complete`. When `remove objects` fails for good (mocked error), the link is `failed`, the instance `complete`, and `objects_not_removed` is logged with the `linkId`. New `test/link-objects.test.ts`: `removeLinkObjects` deletes the three keys and leaves another link's objects                                                                                                                                                                                                                             |
| Check and tests pass                                  | `npm run check` and `npm test -- --run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Existing tests that change with the design (test-writer, slice 1):

- `test/process-link.test.ts` helper `mockOutsideSteps`: mocks `check address` and `check final address` by default
  (result `undefined`), so no Workflow test reaches DoH (`mockSiteverify` rejects any other URL). The default
  `read page` mock becomes `{ title: 'T', text: 'page text', finalUrl: 'https://example.com/<id>' }`; the default
  `fetch page (fallback)` mock becomes `{ key: 'pages/<id>.html', finalUrl: ... }`. `StepMocks` gets entries for the
  two DNS steps. `runLink` disables the two sleeps by name (row 2).
- The step-name test (`mark processing, screenshot, read page, mark done`) changes to the new order, and its
  `read page` result includes `finalUrl`.
- `test/queue.test.ts` (around line 144): the exact `createBatch` params gain `slot` (0, 1, ... in message order).
- `test/fetch-page.test.ts` and `test/page-fallback.test.ts`: the cases that read `fetchPage` / `fetchPageHtml`
  results use the new `{ html, finalUrl }` / `{ key, finalUrl }` shapes.

## Slices

- [x] 1. The test-writer writes the tests in the table above (and the `bot-check` narrowing). Only `test/` is
      committed (`test: failing tests for #29`) while the new tests fail. `npm run check` is expected to be red from
      this commit until slices 2 and 5: `eslint .` lints `test/` with type information, and imports of the
      not-yet-written `src/resolve-host.ts` and `src/link-objects.ts` trip the `no-unsafe-*` rules. Do not weaken
      the tests or the lint config to make it green; the modules make it green.
- [x] 2. `src/resolve-host.ts` (`assertPublicHost`, DoH) and its tests green.
- [x] 3. Reorder: `readPage` returns `finalUrl`, refuses a reply without it and checks `redirectChain`;
      `fetchPage` / `fetchPageHtml` return `finalUrl`; the Workflow runs `check address`, read page, `check
final address`, `screenshot` of `finalUrl`. `browser-run`, `fetch-page`, `page-fallback` tests and this
      slice's `process-link` cases green (the pacing and `remove objects` cases wait for slices 4 and 5).
- [x] 4. Pacing: `slot` in `queue()`, `wait for browser slot` and `pace browser run` sleeps, `max_concurrency: 1` in
      the three consumers. `queue`, `config` and this slice's `process-link` cases green.
- [x] 5. `src/link-objects.ts` and the `remove objects` step. Tests green.
- [x] 6. Type-check `test/`: `package.json` `check` script (last, when every module the tests import exists).
      `npm run check` green, including `tsc -p test/tsconfig.json`.
- [x] 7. PROGRESS.md: decisions log (the five lines above), milestone 7 note "fu4 (#29)", demo script unchanged.
      `npm run check` and `npm test -- --run` pass.
- [ ] 8. (manual) Ahmad, after the CI deploy: save 10 links from `developers.cloudflare.com` at once (one paste
      per link, within the 20-a-minute limit); all 10 end `done` with a screenshot within about 6 minutes on Workers
      Free, and Workers Logs show no `browser_run_429` that ended a link. Save `http://127.0.0.1.nip.io/`: it ends
      `failed` with `blocked_address`, and R2 `stash-screenshots` has no `screenshots/<id>.jpg` or `pages/<id>.*` for
      it.

## Commands for Ahmad

No remote command: no resource is created, and the `max_concurrency` change is deployed by CI from `main`.

| Milestone | Command                                                                                                                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fu4 (#29) | After the CI deploy: save 10 links from `developers.cloudflare.com` at once; all 10 end `done` with a screenshot within about 6 minutes on Workers Free (Workers Logs: no link ended by `browser_run_429`). Save `http://127.0.0.1.nip.io/`: it ends `failed` with `blocked_address`, and R2 `stash-screenshots` holds no object for its id |

## Risks and open questions

- Pacing is per batch: two batches that arrive close together (more than 10 links in a few seconds) can still collide,
  because a second batch starts again at slot 0. The step retries (5 from 15 s, exponential) absorb that; a Durable
  Object slot keeper is the exact fix if it shows up in the logs.
- On Workers Paid the 30 s slots add up to 4.5 minutes to the last link of a batch of 10 that the plan's limit would
  not need. A single saved link (slot 0) is not delayed.
- DNS rebinding: the address can change between `check address` and the browser's own lookup. This only matters
  for the local Chrome of `wrangler dev`; remote Browser Run cannot reach private networks (Docs brief).
- Browser Run's own redirect hops (`meta.redirectChain`) are checked by name only, not resolved; only the first URL
  and the final URL are resolved with DoH.
- The screenshot opens `finalUrl` again and Browser Run may follow a new redirect there; the screenshot reply has no
  `meta`, so that hop is not checked (code review, ship stage).
- No Workflow test checks that `screenshot` gets `page.finalUrl` rather than the first URL, because the step is
  mocked; `takeScreenshot` itself is unit-tested with the URL it is given (code review, ship stage).
- `objects_not_removed` is logged outside a step, so a Workflow replay can log it twice; harmless.
- The fallback's intermediate redirect hops are still checked by name only (`fetchPage`); deployed Workers refuse
  private addresses themselves. Its final URL is resolved by `check final address`.
- If Browser Run's `markdown` reply ever omits `meta.finalUrl`, every link goes through the fallback (logged as
  `page_fallback`); the links still end `done`.
- DoH is a new outside call per link (one or two steps). If `cloudflare-dns.com` is down, the steps retry and then the
  link fails with `dns_unavailable`.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Follow-up 1: the screenshot stays required; PRD.md is not changed.** The issue offers two "Done" options; an
   optional screenshot contradicts PRD section 7 (`done` = title, summary, screenshot and index), which would be a
   PRD change. Keeping it matches the PRD as written, can be undone, and the decision goes to the decisions log with
   a test. Alternative: an optional screenshot, after Ahmad changes PRD section 7.
2. **Follow-up 3: read the page first, then screenshot its final URL.** This deviates from the order of the list in
   PRD section 6.2 (screenshot before reading), which describes the steps, not an ordering requirement; the PRD text
   is not edited. Alternative: a Puppeteer session with request interception, which keeps the order but adds a new
   dependency and more browser time.
3. **Follow-up 2: pacing by batch slot plus a 10 s sleep plus `max_concurrency: 1`**, not a Durable Object slot
   keeper. Why: small, testable, matches the issue's "Done" line. Alternative: a Durable Object that serialises
   Browser Run calls across batches.
4. **Follow-up 4: DoH (`cloudflare-dns.com` JSON API) in its own steps**, not request interception. Alternative:
   Puppeteer request interception.
5. **Follow-up 4: a `markdown` reply without `meta.finalUrl` sends the link to the fallback**, instead of trusting the
   first URL. Alternative: screenshot the first URL (the old behaviour).
6. **Follow-up 6: remove the objects in a step after `mark failed`**, not by a scheduled cleanup; a failing removal
   only logs. Alternative: a Cron Trigger cleanup.
7. **Build: the steps `check address` and `check final address` return the host they checked**, not nothing as the
   Design says. Why: Miniflare's step mock replaces a result only when the mocked value is truthy, so a `null` mock
   ran the real DoH step in the tests. The step result is a short string, and the two test helpers mock it with a host
   name (a small change to the test-writer's helpers). Alternative: keep `void` and mock the DNS steps as errors-free
   by intercepting the DoH fetch in every Workflow test, which spreads DoH fakes over unrelated tests.
8. **Build: `isIpLiteral` exported from `src/fetch-page.ts`**, next to `isBlockedHost`, so `assertPublicHost` can
   tell an IP literal (decided without DNS) from a name, and check that a DoH answer's `data` is an address. Why: the
   parsers live there. Alternative: a second IP parser in `resolve-host.ts`.
9. **Build: a malformed `meta.redirectChain[].url` or `meta.finalUrl` gives `browser_run_bad_reply: bad url in
meta`** (was `bad finalUrl`), one message for both. Alternative: two messages.
10. **Code review: fixed** a `meta.redirectChain` that is not an array of objects (now `browser_run_bad_reply`, so
    the fallback runs, instead of a TypeError retried 5 times); `remove objects` now runs in a `finally`, also when
    `mark failed` fails; `read page` and `fetch page (fallback)` results cached before #29 (no `finalUrl`, a plain
    key) are accepted on replay with the first URL as final URL, so links in flight at deploy time do not fail.
    Alternative for the replay case: rename the changed steps so they run again.
11. **Code review: not fixed here, carried as follow-ups** (all already listed under Risks): redirect hops and the
    screenshot's own navigation are checked by name only; slots count acked messages and do not bound retries; a
    reply without `meta` goes to the fallback (decision 5). Why: each needs a design change (per-hop DoH, a Durable
    Object pacer, or a screenshot action with `meta`), beyond this follow-up issue.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### plan-reviewer, 2026-12-21

**PLAN NEEDS CHANGES**

Must fix:

1. `test/process-link.test.ts` runs every link with `mockSiteverify(true)`, and `mockFetch` rejects any other URL.
   The new `check address` / `check final address` steps would then fail as `dns_unavailable`, and every existing
   `done` case (and `expectOnlySiteverify(fetchSpy, 0)`) would go red. State that `mockOutsideSteps` mocks both DoH
   steps by default (a test can override them). Also give the new default mock shapes: `read page` becomes
   `{ title, text, finalUrl: url }` and `fetch page (fallback)` becomes `{ key, finalUrl }`. The step-name test
   (`toEqual({ title: 'T', text: 'page text' })`) must change to match.
2. `mockFetch` matches by exact `new URL(url).href`, so `test/resolve-host.test.ts` only works if the plan pins the
   DoH request. Give the exact URLs (`https://cloudflare-dns.com/dns-query?name=<host>&type=A`, then `&type=AAAA`, in
   that parameter order; the host lowercased and without a trailing dot) and say whether both queries always run.
   Also define how the two answers combine. An IPv4-only host (AAAA `Status: 0`, empty `Answer`) must pass.
   `dns_no_address` applies only when both queries give no address. Say what a non-zero `Status` other than 3
   (for example 2, SERVFAIL) gives; a retryable `dns_unavailable` fits better.
3. Slice 1's note is wrong. `eslint .` lints `test/` with type information (`recommendedTypeChecked`, `projectService`
   picks up `test/tsconfig.json`). Imports of the missing `src/resolve-host.ts` and `src/link-objects.ts` are
   `error`-typed, and `no-unsafe-call`/`no-unsafe-assignment` report them. So `npm run check` is red from slice 1
   until slices 2 and 5. Say so in the plan, so the build does not "fix" it by weakening the tests.

Checked and fine: each of the six "Done" lines in PR #28 has a design element, a test and a slice. Follow-up 1: PRD
section 7 (line 179) already defines `done` with a screenshot, so nothing in PRD.md changes and nothing is BLOCKED.
Follow-up 3's reorder is one of the "Done" options, and the PRD's step list is left as written (auto-decision 2).
The introspection API has what the tests need: `disableSleeps([{ name }])`, `disableRetryDelays`, `mockStepError`
without a count (fails every attempt), and the `stepResult` timeout for "never ran". The Workflow binding type comes
from `ProcessLink['run']`, so `slot` needs no new `wrangler types`. Every step has one service, can repeat, and
returns a few KB. No remote command is run.

Suggestions:

- The existing `queue.test.ts` case at line 144 asserts exact params without `slot`. Name it as a test to update.
- Logging `objects_not_removed` outside a step can repeat on replay. Fine, but say so.
- Browser Run `redirectChain` hops are checked by name only, like the fallback's. Add this to Risks.
- Follow-up 5: the `scripts.check` string test is a proxy for "check fails on a type error in `test/`". Acceptable.

### plan-reviewer, second pass, 2026-12-21

**PLAN OK**

Must fix: none. The three first-pass items are resolved:

1. "Existing tests that change": `mockOutsideSteps` mocks both DNS steps by default, `read page` and
   `fetch page (fallback)` get `finalUrl`, the step-name test and `queue.test.ts` params change.
2. DoH is pinned: two exact URLs (A then AAAA, always both), normalised host with `encodeURIComponent`, `accept`
   header, Status 0/3 vs other (`dns_unavailable`, retryable), A-only/AAAA-only pass, `dns_no_address` only when
   neither reply has an address, bad `data` fails closed. The resolve-host test row covers each branch.
3. Slice 1 states `npm run check` is red until slices 2 and 5 and forbids weakening tests or lint config.

Nothing new broke: conditional steps (`wait for browser slot`, `check final address`) depend on params or a step
result, so replay is deterministic; each step still has one service and a small result; `test/tsconfig.json`
extends the root (`noEmit`, `resolveJsonModule`), so `tsc -p test/tsconfig.json` and the `package.json` import work.
No remote command is run; the manual slice 8 is listed in "Commands for Ahmad".

Suggestions:

- Slice 3 says "process-link tests green", but the same file holds the pacing (slice 4) and `remove objects`
  (slice 5) cases. Write "the slice's process-link cases green" so the build does not stall on them.
- Since the DoH requests are sequential and exact, the order is only needed if a test asserts it; parallel
  `Promise.all` is fine too if no test checks the order.

Applied: the slice 3 and 4 wording ("this slice's `process-link` cases green"). Not taken: the DoH order stays
fixed (A, then AAAA) because it is simpler to read and test; running them in parallel saves only milliseconds.
