# Plan: [7] Browser Run + R2: screenshot and page Markdown (#4)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/4-browser-run-r2
Spec: PRD.md section 6.2 steps 2 and 3, section 8 (bindings `BROWSER`, `SCREENSHOTS`), section 10 (`GET /api/screenshots/:id`)

## Goal

Each saved link gets a JPEG screenshot from Browser Run's `/screenshot` quick action and its page as Markdown from the
`/markdown` quick action. Both go to R2 under fixed keys (`screenshots/<id>.jpg`, `pages/<id>.md`), and the Workflow
steps return only the key, or the title and a short excerpt. If Browser Run cannot produce the Markdown, a fallback
reads the page with `fetch` and converts it with Workers AI `toMarkdown()`. `GET /api/screenshots/:id` serves the
image, and the page shows each link's title and screenshot.

## Docs brief

From the docs-researcher, December 2026, and the generated `worker-configuration.d.ts` (wrangler 4.170.0).

**Browser Run (formerly Browser Rendering)**

- Binding `"browser": { "binding": "BROWSER" }`. A Worker calls quick actions directly:
  `await env.BROWSER.quickAction('screenshot' | 'markdown', { url, ... })`. No API token or REST call is needed.
  This needs compatibility date 2026-03-24 or later (ours is 2026-11-29). The generated type is `BrowserRun`.
  [quick-actions](https://developers.cloudflare.com/browser-run/quick-actions/),
  [changelog 2026-05-28](https://developers.cloudflare.com/changelog/post/2026-05-28-use-browser-run-quick-actions-directly-from-workers/)
- `quickAction` returns a `Response`.
  - **Screenshot:** success is HTTP 200 with the image (`image/jpeg` when `screenshotOptions.type: 'jpeg'`; the default
    is png, and `quality` with png gives a 400).
  - **Markdown:** success is JSON `{ success: true, result: "<markdown>", meta: { status, title, finalUrl, ... } }`.
    `meta.status` is the HTTP status returned by the origin. `result` starts with YAML frontmatter holding `title` when
    the page provides one.
  - **Errors:** `{ success: false, errors: [{ code, message }] }` with HTTP 400, 422, 429, 500 or 503. A header
    `X-Browser-Ms-Used` gives the browser time used.
  - Sources: `BrowserRun` in `worker-configuration.d.ts`,
    [markdown API](https://developers.cloudflare.com/api/resources/browser_rendering/subresources/markdown/methods/create/),
    [screenshot API](https://developers.cloudflare.com/api/resources/browser_rendering/subresources/screenshot/methods/create/)
- **Status codes:** 422 means a problem with the site itself (timeout, crash, too much memory), or for markdown code
  `2012`, an HTML-to-Markdown conversion failure. 429 is Browser Run's own rate limit (code `2001`). For `/screenshot`,
  nothing documents the target page's status: the image of an error page comes back as a success.
  [faq](https://developers.cloudflare.com/browser-run/faq/), [limits](https://developers.cloudflare.com/browser-run/limits/)
- **Options:** `viewport` defaults to 1920x1080. `gotoOptions.timeout` defaults to 30 s (max 60 s) and
  `gotoOptions.waitUntil` defaults to `domcontentloaded`. `actionTimeout` is at most 120 s.
  [timeouts](https://developers.cloudflare.com/browser-run/reference/timeouts/)
- **Limits:** Workers Free allows 10 minutes of browser time a day and 1 quick action per 10 s. Workers Paid has no
  daily cap (10 h/month included, then $0.09/h) and allows 30 quick actions per second. Billing is by browser time
  only. [limits](https://developers.cloudflare.com/browser-run/limits/), [pricing](https://developers.cloudflare.com/browser-run/pricing/)
- **Local:** since 2026-11-13, `wrangler dev` runs `quickAction()` against a local Chrome (miniflare downloads it).
  Tests must mock it and never reach it. Nothing is created remotely: the binding is config only.
  [changelog 2026-11-13](https://developers.cloudflare.com/changelog/post/2026-11-13-quick-actions-local-dev/),
  [vitest](https://developers.cloudflare.com/workers/testing/vitest-integration/)
- **Environments:** bindings are not inherited, so `browser` is declared per environment.
  [environments](https://developers.cloudflare.com/workers/wrangler/environments/)

**R2**

- Binding `r2_buckets: [{ "binding": "SCREENSHOTS", "bucket_name": "..." }]`, declared at the top level, in
  `env.production`, in `env.staging` and in `env.staging.previews`. `preview_bucket_name` is only for `wrangler dev`
  and is not needed. [config](https://developers.cloudflare.com/workers/wrangler/configuration/),
  [previews config](https://developers.cloudflare.com/workers/previews/configuration/)
- A preview's Workflow binding runs the deployed staging Workflow with its bindings. So previews must bind
  `SCREENSHOTS` to the staging bucket, or a preview's `GET /api/screenshots/:id` gives 404.
  [previews resources](https://developers.cloudflare.com/workers/previews/resources/#workflows)
- **Bucket names:** lowercase letters, digits and hyphens, 3 to 63 characters.
  [create-buckets](https://developers.cloudflare.com/r2/buckets/create-buckets/)
  - REST: `GET /accounts/{id}/r2/buckets` lists the buckets; `POST /accounts/{id}/r2/buckets` with `{ name }` creates one.
  - Wrangler: `npx wrangler r2 bucket create <name>`.
  - [create API](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/create/)
  - The plan stage checked with a GET (2026-12-21): the call succeeded and the account has no buckets yet.
- **Runtime API:** [reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
  - `put(key, value, { httpMetadata: { contentType } })`. A `ReadableStream` needs a known length, so use
    `await res.arrayBuffer()`.
  - A put to the same key overwrites, so fixed-key retries are safe to repeat. Writes to one key are limited to 1 per
    second. [limits](https://developers.cloudflare.com/r2/platform/limits/)
  - `get(key)` gives `R2ObjectBody | null`; `writeHttpMetadata(headers)` and `httpEtag` copy the stored metadata.
- **Plan and price:** R2 needs an R2 subscription on the account. The list call above suggests it is active; the
  build's first POST confirms it. Free tier: 10 GB-month, 1M Class A and 10M Class B operations per month.
  [pricing](https://developers.cloudflare.com/r2/pricing/)
- **Access:** buckets are private by default; keep them private and serve only through the Worker. Check the route's
  `:id` and turn it into the fixed key, never pass a raw path.
  [usage](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/)
- **Deploy token:** deploying a Worker with an R2 binding needs no permission on the bucket itself, so the CI tokens
  stay as they are. [authorization](https://developers.cloudflare.com/workers/authorization/workers/#bindings)
- **Tests:** R2 runs offline in Miniflare. Storage is isolated per test file, not per test, so use unique keys, and
  consume or cancel every `get()` body.
  [isolation](https://developers.cloudflare.com/workers/testing/vitest-integration/isolation-and-concurrency/),
  [known issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/)

**Workers AI `toMarkdown()` (fallback)**

- `env.AI.toMarkdown({ name, blob })` gives `{ id, name, format: 'markdown' | 'text' | 'error', mimetype, tokens, data, error? }`.
  It needs `"ai": { "binding": "AI" }`. HTML (`text/html`) is supported and is free for most formats. It does not
  fetch URLs. [binding](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/usage/binding/),
  [formats](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/supported-formats/)
- Workers AI has no local simulation: locally the binding calls the real service and needs `npx wrangler login`. Tests
  pass a fake. [local development](https://developers.cloudflare.com/workers/local-development/)

**Workflows**

- `NonRetryableError` from `cloudflare:workflows`; its message is kept (2026-05-14). Step results are at most 1 MiB.
  Default step config: 5 retries, 10 s delay, exponential backoff, 10 min timeout.
  [sleeping-and-retrying](https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/),
  [limits](https://developers.cloudflare.com/workflows/reference/limits/)

## Design

### Bindings in `wrangler.jsonc`

Run `npx wrangler types` afterwards (rule 5).

| Binding                               | Top level (= production) | `env.production`    | `env.staging`               | `env.staging.previews`      |
| ------------------------------------- | ------------------------ | ------------------- | --------------------------- | --------------------------- |
| `"browser": { "binding": "BROWSER" }` | yes                      | yes                 | yes                         | no (see below)              |
| `"ai": { "binding": "AI" }`           | yes                      | yes                 | yes                         | no                          |
| `r2_buckets` `SCREENSHOTS`            | `stash-screenshots`      | `stash-screenshots` | `stash-screenshots-staging` | `stash-screenshots-staging` |

- **Previews:** a preview Worker only serves the API and the page. It never runs the Workflow (that is the deployed
  staging Worker), so it needs `SCREENSHOTS` (read) and not `BROWSER` or `AI`.
- **`env.production`:** its values stay an exact copy of the top level.

### Files

- `src/fetch-page.ts`: export the existing `checkTarget` as `assertFetchable(url: URL)`, so the browser steps reuse
  the protocol and SSRF check. Add `extractTitle(html)`: the `<title>` text, trimmed, at most 200 characters, or null.
  It moves here from `fetchTitle` in `process-link.ts`.
- `src/browser-run.ts` (new): Browser Run plus the R2 write of its output. Each function takes the bindings as
  parameters, so tests pass fakes.
  - `screenshotKey(id)` returns `screenshots/<id>.jpg`; `pageKey(id)` returns `pages/<id>.md`.
  - `takeScreenshot(browser, bucket, linkId, url): Promise<string>`
    1. Runs `assertFetchable`.
    2. Calls `quickAction('screenshot', { url, viewport: { width: 1280, height: 800 }, gotoOptions: { waitUntil: 'load', timeout: 30000 }, screenshotOptions: { type: 'jpeg', quality: 70 } })`.
    3. On a 200 whose `content-type` is `image/jpeg`, puts `await res.arrayBuffer()` at `screenshotKey(linkId)`
       with `contentType: 'image/jpeg'`, logs `screenshot_saved` (`linkId`, `bytes`, `browserMs`) and returns the key.
    4. Any other answer throws `browserRunError(res)`. A 200 with another content type throws
       `NonRetryableError('browser_run_bad_content_type: <type>')` (the answer will not change; the link fails).
  - `readPage(browser, bucket, linkId, url): Promise<PageText>`, where `PageText = { title: string | null; text: string }`
    1. Runs `assertFetchable`.
    2. Calls `quickAction('markdown', { url, gotoOptions: { waitUntil: 'load', timeout: 30000 } })`.
    3. A response that is not OK throws `browserRunError(res)`. A 200 whose JSON says `success: false`, has no string
       `result`, or is not JSON throws `NonRetryableError('browser_run_bad_reply: ...')`, so the fallback takes over.
    4. When `meta.status` is 400 to 499, throws `NonRetryableError('HTTP <status>')` (the site said no; the same message
       form as `fetchPage`). When it is 500 or more, throws `Error('HTTP <status>')`, so the step retries.
    5. Otherwise puts the full Markdown at `pageKey(linkId)` (`text/markdown; charset=utf-8`), logs `page_saved`
       (`linkId`, `chars`) and returns `pageText(markdown, meta?.title)`.
  - `pageText(markdown, metaTitle)`:
    - **Title:** `metaTitle`, else the frontmatter `title:`, else the first `# ` heading. Trimmed, at most 200
      characters, `null` if empty.
    - **Text:** the Markdown without its frontmatter, cut to `MAX_TEXT_CHARS = 8000` characters. The result is a few
      KB at most, well under 1 MiB.
  - `browserRunError(res)` reads the JSON error body, if any, and builds the message
    `browser_run_<status>: <first error message>`.
    - 429 or 500 and up give a plain `Error` (the step retries).
    - 400, 422 and other 4xx give a `NonRetryableError`: our request or the site cannot work, so retrying wastes
      browser time.
    - The `browser_run_` prefix marks "Browser Run itself failed", as opposed to `HTTP 4xx` from the site.
- `src/page-fallback.ts` (new): the fallback for the page text.
  - `fetchPageHtml(bucket, linkId, url): Promise<string>`: `fetchPage(url)` (SSRF check on every redirect, 512 KB cap,
    4xx not retried), then puts the HTML at `pages/<id>.html` (`text/html; charset=utf-8`) and returns that key. The
    HTML goes through R2 and not through step state, because 512 KB of text can grow past 1 MiB once serialised.
  - `convertPage(ai, bucket, linkId, htmlKey): Promise<PageText>`:
    1. Reads the HTML from R2. A missing object throws an `Error`, so the step retries.
    2. Calls `ai.toMarkdown({ name: 'page.html', blob: new Blob([html], { type: 'text/html' }) })`.
    3. `format: 'error'` throws `NonRetryableError('to_markdown_failed: <error>')`.
    4. Puts the Markdown at `pageKey(linkId)` and returns `pageText(markdown, extractTitle(html))`.
- `src/process-link.ts`, the Workflow steps (below). `fetchTitle` and the `fetch title` step are removed: the title now
  comes from the page step.
- `src/index.ts`: route `GET /api/screenshots/:id` → `serveScreenshot(env, id)`.
  - An id that is not a UUID (`/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`) gives 404
    `not_found`, and R2 is not called.
  - Otherwise it reads `screenshotKey(id)`. A missing object gives 404 `not_found`.
  - Found: 200 with the body and these headers: `writeHttpMetadata` (content type), `etag: httpEtag`,
    `cache-control: private, max-age=3600` and `x-content-type-options: nosniff`.
  - Other methods on that path stay 404, as today.
- `public/link-view.js` (new, ES module, no DOM): `linkView(link)` returns `{ text, imageUrl, imageAlt }`.
  - `text` is `` `${title ?? url} (${status})` `` as today.
  - `imageUrl` is `/api/screenshots/<encodeURIComponent(id)>` when `screenshot_key` is set, else `null`.
  - `imageAlt` is `Screenshot of <title ?? url>`.
  - JSDoc types, like `reply.js`.
- `public/app.js`: each `<li>` gets a text line (`textContent`) and, when `imageUrl` is set, an
  `<img loading="lazy" width="320">` with `src` and `alt` set as properties, never as HTML.
- `public/index.html`: a small CSS rule for the image (`max-width: 100%`, border).
- `vitest.config.mts`: set `remoteBindings: false` in `cloudflareTest()`, always. The plugin connects Workers AI
  remotely by default, so a logged-in session would stay green while CI (no credentials) goes red. Do not set
  `remote: false` on `ai`; Wrangler rejects it.
- `test/fetch-page.test.ts` (test-writer): its about 15 cases that call `fetchTitle` (SSRF, redirects, status codes,
  512 KB cap) move to `fetchPage` plus `extractTitle` (a local helper `titleOf(url)` in the test file). Every SSRF,
  redirect and cap case is kept, and `extractTitle` gets its own cases (none, whitespace, longer than 200).
- `test/helpers.ts` (test-writer):
  - a fake `BrowserRun` whose `quickAction` is a `vi.fn` answering from a per-action script (image, Markdown JSON,
    error JSON with a status, or a thrown error);
  - a fake `Ai` with `toMarkdown`;
  - `deleteObject` / unique ids so R2 tests in one file do not see each other's objects.
- `PROGRESS.md`: decisions log lines, a section for 7, a demo script step (screenshot in the list, the R2 objects in
  the dashboard), and the Commands for Ahmad rows.

### Workflow steps

One outside service per step. The R2 write of a step's own output under a fixed key counts with that step, as PRD 6.2
says ("save to R2 ... return only the key"). Every step is safe to repeat. All results are under 1 MiB.

| #   | Step name                 | Service          | Retries / timeout                                                          | Result                       |
| --- | ------------------------- | ---------------- | -------------------------------------------------------------------------- | ---------------------------- |
| 1   | `mark processing`         | D1               | default                                                                    | none                         |
| 2   | `screenshot`              | Browser Run → R2 | `{ limit: 5, delay: '15 seconds', backoff: 'exponential' }`, `'2 minutes'` | key (`screenshots/<id>.jpg`) |
| 3   | `read page`               | Browser Run → R2 | same as 2                                                                  | `{ title, text }`            |
| 3a  | `fetch page (fallback)`   | the site → R2    | `{ limit: 3, delay: '5 seconds', backoff: 'exponential' }`, `'30 seconds'` | key (`pages/<id>.html`)      |
| 3b  | `convert page (fallback)` | Workers AI → R2  | `{ limit: 3, delay: '10 seconds', backoff: 'exponential' }`, `'1 minute'`  | `{ title, text }`            |
| 4   | `mark done`               | D1               | default                                                                    | none                         |
| —   | `mark failed` (in catch)  | D1               | as today                                                                   | none                         |

- Steps 3a and 3b run only when step 3 failed with a message that starts with `browser_run_`: Browser Run itself
  could not produce the Markdown, for example a 422 code `2012` conversion failure, or 429 or 5xx after all retries.
  The step that runs 3a logs `page_fallback` (`linkId`, `reason`).
- Any other failure of step 3 goes to `mark failed`: `HTTP 4xx` from the site, `blocked_address`, `blocked_protocol`.
- `mark done` sets `status = 'done', title = ?, screenshot_key = ?` by id (bound parameters).
- `text` is returned for the summary step of issue 8 and is not stored in D1.
- A failure in step 2 (screenshot) is final, through `mark failed`: PRD section 7 says `done` means the screenshot is
  ready.
- With retries of 15 s × 2^n (about 7.5 minutes in all), a batch of 10 links can wait out Browser Run's Free-plan
  limit of 1 quick action per 10 s.

### Decisions and the alternative considered (these go to the decisions log)

- **Quick actions through the `BROWSER` binding:** no API token in the Worker, and typed. Alternative: the REST API with
  a `Browser Run - Edit` token as a secret.
- **The step order stays as in the PRD (screenshot, then page):** the screenshot step cannot see the site's status, so
  a 403 or 404 page is detected by the page step's `meta.status`, which ends the link `failed` without retries. The
  cost is one wasted screenshot per blocked site. Alternative: read the page first and skip the screenshot on a 4xx.
  That spends less browser time, but it changes the PRD's step order.
- **Fallback through R2 in two steps (`fetch page`, `convert page`):** one outside service per step, and 512 KB of HTML
  never goes through step state. Alternative: one step that does fetch, `toMarkdown` and put; or no fallback until
  issue 8 adds the `AI` binding.
- **The fallback runs only on Browser Run's own failures (`browser_run_`):** a site that answered 4xx is not fetched
  again. Alternative: fall back on any failure.
- **Screenshot failure is final:** `done` means title and screenshot (PRD section 7). Alternative: an optional
  screenshot, with the link `done` without an image.
- **Previews bind only `SCREENSHOTS`:** they serve images and never run the Workflow. Alternative: bind `BROWSER` and
  `AI` too, for symmetry.
- **`GET /api/screenshots/:id` checks for a UUID and sends `private, max-age=3600`:** no raw path reaches R2, and the
  browser may cache the image (a re-saved link gets a new id, so a new URL). Alternative: `no-store`, or a public
  bucket (r2.dev).
- **JPEG at 1280x800, quality 70, viewport only:** small objects that are fast to load in a list. Alternative: full
  page, or PNG.

## Tests (written first)

All offline. Browser Run and Workers AI are fakes passed as parameters. R2 is Miniflare's local R2 (`env.SCREENSHOTS`).
Workflow tests mock the `screenshot`, `read page` and fallback steps with `mockStepResult` / `mockStepError`, so no
test reaches the local Chrome or Workers AI. The fetch spy (`mockFetch`) still fails any unexpected outside call.

| Acceptance criterion                                                                     | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Screenshot via `/screenshot`, saved at `screenshots/<id>.jpg`, returns only the key      | `test/browser-run.test.ts`: `takeScreenshot` calls `quickAction('screenshot', …)` with the URL and `screenshotOptions.type: 'jpeg'`; the bytes are in R2 at `screenshots/<id>.jpg` with content type `image/jpeg`; the return value is exactly that key (a string); a second call overwrites the same key (one object)                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Page via `/markdown`, full Markdown at `pages/<id>.md`, returns title and truncated text | `test/browser-run.test.ts`: `readPage` stores the full Markdown at `pages/<id>.md`; returns `{ title, text }` with `title` from `meta.title`; falls back to the frontmatter `title:`, then the first `# ` heading, then `null`; `text` has no frontmatter and at most 8000 characters for a 200 000-character page; `JSON.stringify(result).length` is under 16 KB; a title is cut to 200 characters                                                                                                                                                                                                                                                                                                                                                                                  |
| Fallback: `fetch` + `toMarkdown()`                                                       | `test/page-fallback.test.ts`: `fetchPageHtml` stores the page HTML at `pages/<id>.html` and returns the key (fetch spy serves the page); a 404 page throws `NonRetryableError`; a private address is refused before any fetch. `convertPage` calls `toMarkdown` with a `text/html` blob, stores the Markdown at `pages/<id>.md`, returns the `<title>` as title; `format: 'error'` throws `NonRetryableError`; a missing HTML object throws a retryable `Error`                                                                                                                                                                                                                                                                                                                       |
| 4xx is not retried                                                                       | `test/browser-run.test.ts`: `readPage` with `meta.status` 403 or 404 throws `NonRetryableError('HTTP 403')` and stores nothing; `meta.status` 502 throws a plain `Error`; a 200 with `success: false`, without a string `result` or not JSON throws `NonRetryableError` with prefix `browser_run_bad_reply`; `takeScreenshot` with a 200 `image/png` answer throws and stores nothing. `browserRunError`: 429 and 503 give a plain `Error` with prefix `browser_run_`; 400 and 422 give `NonRetryableError` with prefix `browser_run_`; a non-JSON error body still gives a message. Both functions refuse `http://127.0.0.1/` with `NonRetryableError` and never call `quickAction`                                                                                                  |
| One outside service per step; every step safe to repeat                                  | `test/process-link.test.ts`: with `screenshot` and `read page` mocked, the link ends `done` with `title` and `screenshot_key = screenshots/<id>.jpg`; the step names are exactly those of the table (introspection of the mocked steps runs); `read page` failing with `NonRetryableError('HTTP 403')` ends `failed` with error `HTTP 403`, and the fallback steps do not run (their mocks are not used, the error is not from them); `read page` failing with `browser_run_422: …` runs both fallback steps (mocked) and ends `done` with the fallback title, and so does `browser_run_bad_reply: …`; `screenshot` failing ends `failed`; `mark failed` still retries on its own (existing test kept). Repeating `takeScreenshot` and `readPage` gives the same keys (covered above) |
| Existing SSRF, redirect and size-cap coverage kept (`fetchTitle` removed)                | `test/fetch-page.test.ts`: every case that called `fetchTitle` now calls `fetchPage` + `extractTitle` (helper `titleOf`) with the same assertions; new `extractTitle` cases: no `<title>` gives `null`, whitespace is trimmed, a title longer than 200 characters is cut                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /api/screenshots/:id` serves the image; 404 if none                                 | `test/screenshots.test.ts`: an object put at `screenshots/<uuid>.jpg` is served with 200, `content-type: image/jpeg`, an `etag`, `cache-control: private, max-age=3600`, `x-content-type-options: nosniff`, and the same bytes; a UUID with no object gives 404 `{ error: 'not_found' }`; `../x`, an encoded slash and a non-UUID id give 404; `POST /api/screenshots/<uuid>` gives 404; no outside fetch                                                                                                                                                                                                                                                                                                                                                                             |
| Page shows title and screenshot                                                          | `test/link-view.test.ts`: `linkView` gives `Title (done)` and `/api/screenshots/<id>` for a link with a screenshot; the URL as text and `imageUrl: null` without one; an id with special characters is URL-encoded; `imageAlt` names the title                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Tests mock Browser Run and R2                                                            | All of the above use the fake `BROWSER` and `AI` and local R2; `test/delivery-config.test.ts` / `test/config.test.ts`: `SCREENSHOTS` is declared at the top level, in production (`stash-screenshots`), in staging and its previews (`stash-screenshots-staging`); `BROWSER` and `AI` at the top level, in production and in staging; production's `r2_buckets`, `browser` and `ai` equal the top level; `stash-screenshots` joins the production values that must not appear in previews                                                                                                                                                                                                                                                                                             |

## Slices

- [x] 1. Remote R2 buckets through the Cloudflare MCP server: GET `/accounts/${accountId}/r2/buckets`. If
      `stash-screenshots` or `stash-screenshots-staging` is missing, create it with POST
      `/accounts/${accountId}/r2/buckets` and body `{ name: '<name>' }`, one call each. If a bucket cannot be created
      (R2 not active, or any POST error after one retry), record it under Auto-decisions as OPEN and end the run with
      `BLOCKED: R2 bucket <name> could not be created`: a Worker upload fails when a bound bucket does not exist, so
      merging would break the deploy on `main`. Record the result in this plan and in PROGRESS.md "Commands for Ahmad"
      (done).
      Result (2026-12-21): the GET listed no buckets; one POST each created `stash-screenshots` and
      `stash-screenshots-staging` (location EEUR, Standard storage class).
- [x] 2. Config: the bindings table above in `wrangler.jsonc`, then `npx wrangler types`. Set `remoteBindings: false` in
      `cloudflareTest()` in `vitest.config.mts`. Run `npm test -- --run` and check that the pool starts without
      credentials and does not download Chrome (no test calls the browser binding). Config tests green.
      Result: the pool starts and prints only a warning that AI bindings are remote; no Chrome download. The queue tests
      had mocked the removed `fetch title` step, so their Workflows reached the local `BROWSER` binding; they now mock
      `screenshot` and `read page`.
- [x] 3. `src/fetch-page.ts` (`assertFetchable`, `extractTitle`) and `src/browser-run.ts` (`takeScreenshot`, `readPage`,
      `pageText`, `browserRunError`, keys); `test/browser-run.test.ts` green.
- [x] 4. `src/page-fallback.ts` (`fetchPageHtml`, `convertPage`); `test/page-fallback.test.ts` green.
- [x] 5. `src/process-link.ts`: the steps of the table, fallback on `browser_run_`, `mark done` with `screenshot_key`;
      `fetchTitle` and its step removed; `test/process-link.test.ts` and the moved `test/fetch-page.test.ts` cases
      green.
- [x] 6. `GET /api/screenshots/:id` in `src/index.ts`; `test/screenshots.test.ts` green.
- [x] 7. `public/link-view.js`, `public/app.js`, `public/index.html`; `test/link-view.test.ts` green. Check by hand with
      `npm run dev` that the list renders. Without a Wrangler login the `AI` binding may stop `wrangler dev` from
      starting; then try `npx wrangler dev --local`, and if that does not start either, note it and leave the check to
      slice 10.
      Result: `npm run dev` started (AI shown as remote); `/` served the page with the image CSS, `/link-view.js` was
      served, `GET /api/links` answered 200 and `GET /api/screenshots/<uuid>` answered 404 `not_found`. Saving a link
      (which starts Browser Run and the local Chrome) is left to slice 10.
- [x] 8. PROGRESS.md: decisions log lines, a section "7. Browser Run + R2" (done items, new modules), milestone status,
      a demo script step. `npm run check` and `npm test -- --run` green.
- [ ] 9. (manual) After the CI deploy (production and staging): on the live URL, save a page (for example
      `https://developers.cloudflare.com/r2/`); it reaches `done` with its title, and the list shows the screenshot.
      In the dashboard: R2 → `stash-screenshots` holds `screenshots/<id>.jpg` and `pages/<id>.md`; Browser Run → usage
      shows the browser time. Save `https://example.com/does-not-exist-404`: it ends `failed` with `HTTP 404`. Check the
      Workers plan: on Workers Free, Browser Run allows 10 minutes a day and 1 quick action per 10 s, so a batch of links
      is slow, and many in a day fail after the retries.
- [ ] 10. (manual) Locally: `npx wrangler login` (Workers AI has no local simulation), then `npm run dev`; save a link.
      The first quick action downloads a local Chrome. The R2 objects show in the Local Explorer
      (`/cdn-cgi/local/explorer/api/r2/buckets`).

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                        | Done |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 7 (#4)    | R2 buckets `stash-screenshots` and `stash-screenshots-staging`: checked or created by the 7 build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here). If the build notes that R2 is not active: Cloudflare dashboard → R2 → Overview → activate, then `npx wrangler r2 bucket create stash-screenshots` and `npx wrangler r2 bucket create stash-screenshots-staging` |      |
| 7 (#4)    | After the CI deploy: on the live URL save `https://developers.cloudflare.com/r2/`; it reaches `done` with title and screenshot. R2 → `stash-screenshots` has `screenshots/<id>.jpg` and `pages/<id>.md`. Save a URL that answers 404: it ends `failed` with `HTTP 404`                                                                                                                                         |      |
| 7 (#4)    | Check the Workers plan (dashboard → Workers & Pages → Plans). On Workers Free, Browser Run allows 10 minutes a day and 1 quick action per 10 s: fine for a demo of a few links, slow for 10 at once. Workers Paid ($5/month) removes the daily cap                                                                                                                                                             |      |
| 7 (#4)    | Locally: `npx wrangler login` before `npm run dev` (the `AI` binding of the fallback calls the real Workers AI); the first quick action downloads a local Chrome                                                                                                                                                                                                                                               |      |

## Risks and open questions

- **Browser Run on Workers Free:** 10 minutes a day and 1 quick action per 10 s. The retries (about 7.5 minutes)
  absorb a batch; a busy day can still fail links. The plan check is a manual row.
- **The binding may not return `meta`:** the docs show `meta` in the REST reference only. `pageText` falls back to the
  frontmatter and the heading for the title, and a missing `meta.status` is treated as OK.
- **Workers AI in the test pool:** the `AI` binding is remote only, so slice 2 always sets `remoteBindings: false`
  (CI has no credentials). The fallback code is tested with a fake passed as a parameter, so no test depends on the
  binding itself.
- **Local Chrome:** a Workflow test that does not mock a browser step would start the local Chrome (and download it in
  CI). Every Workflow test mocks steps 2, 3, 3a and 3b, and the fetch spy fails any unexpected outside call.
- **Leftover objects:** a link that fails after its screenshot leaves `screenshots/<id>.jpg` (and maybe
  `pages/<id>.md`) in R2. Re-saving gives a new id. Cleanup is out of scope (a follow-up); storage is tiny.
- **A screenshot of an error page:** for a 4xx site the screenshot step saves an image of the error page before the
  page step fails the link. That costs one quick action.
- **R2 not active on the account:** the first POST in slice 1 shows it, and the run stops (BLOCKED) rather than merge
  a config whose bucket does not exist. The list GET already succeeded, so R2 is probably active.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **The fallback (`fetch` + `toMarkdown()`) is built now, with an `AI` binding added in this issue.** Why: it is in
   the acceptance criteria. The binding needs no remote resource, and issue 8 reuses it. Alternative: move the
   fallback to issue 8, which would change this issue's scope.
2. **The fallback runs only when Browser Run itself failed** (message prefix `browser_run_`), in two steps through R2.
   Why: one outside service per step, no large step results, and no fetch again of a site that said 4xx.
   Alternative: one step for fetch + convert + put, or a fallback on any failure.
3. **The PRD step order is kept (screenshot, then page).** Why: no PRD change. A 4xx site is caught by the page step
   (`meta.status`) and ends `failed` without retries; the cost is one screenshot. Alternative: page first.
4. **A failed screenshot fails the link.** Why: PRD section 7 defines `done` with a screenshot. Alternative: optional
   screenshot.
5. **Bucket names `stash-screenshots` (production, top level) and `stash-screenshots-staging` (staging and previews),
   no location hint.** Why: the naming of the other staging resources; previews must see what the staging Workflow
   writes. Alternative: one bucket with key prefixes per environment, which mixes staging and production data.
6. **Previews bind only `SCREENSHOTS`.** Why: a preview never runs the Workflow. Alternative: all bindings.
7. **Step retries: 5 × 15 s exponential, 2-minute timeout for the two Browser Run steps.** Why: they wait out the
   Free-plan rate limit (1 per 10 s). Alternative: the defaults (10 s delay, 10-minute timeout).
8. **Screenshot JPEG 1280x800, quality 70, viewport only; excerpt 8000 characters; title at most 200 characters.**
   Why: small objects and step results; enough text for the summary in issue 8. Alternative: full page or PNG, and a
   longer excerpt.
9. **`GET /api/screenshots/:id` takes only a UUID and answers `cache-control: private, max-age=3600`.** Why: no raw
   path reaches R2, and the app is private behind Access. Alternative: `no-store`, or a public bucket.
10. **Leftover R2 objects of failed links are not cleaned up.** Why: out of scope, and the storage is tiny.
    Alternative: delete them in `mark failed`, which adds a second service to that step.
11. **Build: the fallback check accepts a class-name prefix** (`/^(?:\w+: )?browser_run_/`). Why: in the Workflow, a
    step error's message can arrive as `NonRetryableError: browser_run_422: ...` (seen with `mockStepError`), so a
    plain `startsWith('browser_run_')` never ran the fallback. Alternative: match `browser_run_` anywhere in the message.
12. **Build: `browser_run_bad_content_type` is a `NonRetryableError`** (the plan-reviewer's suggestion). Why: the
    answer will not change, and retries cost browser time. Alternative: a plain Error, retried 5 times.
13. **Build: `extractTitle` gives `null` for an empty or whitespace-only `<title>`**, like `pageText`. Why: one rule for
    "no title", so the list shows the URL. Alternative: keep the old `fetchTitle` behaviour (an empty string).
14. **Build: `readPage` also checks `meta.finalUrl` with `assertFetchable`** (from the security-guidance review). Why:
    the browser follows redirects itself, so a public URL that redirects to a blocked host would pass a check of the
    first URL only. That matters for the local Chrome of `wrangler dev`, which can reach localhost; Cloudflare's
    remote browsers have no route into this Worker's network. Limit: the screenshot reply has no final URL, so only its
    first URL is checked. Alternative: a Puppeteer session with request interception on every request, which is much
    more code than quick actions.
15. **Build: the tests and the implementation were written in the same session.** The test-writer ran in the
    background while the code was written, so the tests were committed after they were already green, not while they
    failed. They were written from the plan's tests table, not from the code. Alternative: wait for the test-writer
    before writing any code.
16. **Review: an exception from the `BROWSER` binding becomes `browser_run_unavailable`** (retryable). Why: a lost
    connection inside the binding had no `browser_run_` prefix, so the page fallback never ran. Alternative: fall back
    on every page-step error except `HTTP 4xx` and `blocked_*`.
17. **Review: `GET /api/screenshots/:id` serves an image only when a `links` row with that id has that
    `screenshot_key`** (set by `mark done`). Why: the screenshot reply has no final URL, so the image of a page that
    redirected to a blocked host was left in R2 and served for the failed link, on the page path and on the fallback
    path. One bound D1 query per image closes every case where it is served. Alternatives: delete the screenshot in
    `mark failed` (a second service in that step), or request interception in a Puppeteer session. Kept as decisions 4 and 7: a failed screenshot still fails the link, and the Free-plan rate
    limit is still met with retries only (both in the pull request's follow-ups).

## Follow-ups

Found in the build, outside this issue's change (for the pull request's `## Follow-ups`):

- `npx tsc -p test/tsconfig.json` reports two errors in `test/bot-check.test.ts:28-29` (`message` on the `ok: true`
  branch of the `readBotToken` result). They were on `main` before this issue. `npm run check` does not type-check
  `test/`, so CI does not see them; adding the test tsconfig to `check` would.
- The screenshot quick action checks only the first URL (no final URL in its reply). Options: take the screenshot
  after `read page` and pass `meta.finalUrl` to it (this changes the PRD's step order), or a Puppeteer session with
  request interception.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES

Must fix:

1. `test/fetch-page.test.ts` imports `fetchTitle` from `src/process-link.ts` (SSRF, redirect, status and 512 KB-cap
   cases, about 15 tests). The plan removes `fetchTitle` but does not say what happens to these tests. Add a row to
   the tests table and a slice step: the test-writer moves them to `fetchPage` + `extractTitle` (or `fetchPageHtml`)
   and keeps every SSRF, redirect and cap case. Otherwise slice 5 breaks the suite, or coverage is lost without anyone noticing.
2. The Vitest config is `vitest.config.mts`, not `vitest.config.ts`. The Vitest plugin connects Workers AI remotely
   by default ("Remote only (mock offline)", vitest-integration docs), so a session that is logged in stays green and
   CI, which has no credentials, goes red. Slice 2 must set `remoteBindings: false` in `cloudflareTest()` every time,
   not only "if the pool asks". Do not set `remote: false` on `ai`, because Wrangler rejects it.
3. Slice 1: if a bucket cannot be created (R2 not active, or any POST error), end the run with `BLOCKED: <reason>`
   and do not go on. A Worker upload fails when a bound bucket does not exist, so auto-merging this pull request
   would break the deploy job on `main`.

Suggestions:

- Slice 2: check that the `browser` binding does not make the test pool start or download Chrome (it would slow CI).
  If it does, note it in AI_NOTES.md.
- `readPage`: treat a 200 whose JSON has `success: false` (or no string `result`) as `browserRunError`, and test that case.
- `takeScreenshot`: store the `content-type` of the response, or require `image/jpeg`, so the stored metadata always
  matches the bytes.
- Slice 7's check by hand: `npm run dev` fails to start without a Wrangler login (AI proxy session). If no login is
  available, start the dev server with `--local`.

Checked and fine: all five acceptance criteria have a design element, a test and a slice; the scope matches PRD
6.2 steps 2 and 3, section 8 and section 10. Step results are under 1 MiB, every write uses a fixed key, 4xx errors
end in NonRetryableError, the fallback runs from a cached step error (deterministic), the structured logs are named,
there are no secrets, and the remote work is limited to the R2 bucket POSTs the run is allowed to make, plus manual slices.

### Plan re-review (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

Must fix: none. All three items from the first review are done:

1. A tests-table row, the Files entry and slice 5 move the `fetchTitle` cases in `test/fetch-page.test.ts` to
   `fetchPage` + `extractTitle` and keep every case.
2. `vitest.config.mts` always sets `remoteBindings: false` (Design and slice 2), and slice 2 checks that no Chrome is downloaded.
3. Slice 1 ends with `BLOCKED` if a bucket cannot be created.

The suggestions are in too: `browser_run_bad_reply` (non-retryable, so the fallback runs), JPEG only for the
screenshot, and `--local` for the slice 7 check. All of them are tested.

Suggestions (optional):

- `test/process-link.test.ts`: add a case where `read page` fails with `browser_run_bad_reply` and both fallback steps run.
- `browser_run_bad_content_type` is retried 5 times at 15 s × 2^n. That costs browser time for an answer that will
  not change. Consider `NonRetryableError`.
