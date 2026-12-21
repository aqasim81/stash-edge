# Plan: [15] Analytics Engine metrics and /api/stats (#10)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/10-analytics-stats
Spec: PRD.md section 6.7 (metrics), 8 (architecture: `Analytics Engine via ctx.waitUntil()`, binding `METRICS`), 10
(`GET /api/stats`), 11 (security: secrets only as Worker secrets); depends on #2 [6c] (closed).

## Goal

Every link whose processing ends (`done` or `failed`) writes exactly one Analytics Engine data point with its final
status, total time, time per step, AI latency and failure reason. `GET /api/stats` returns the counts per status and
the median times of the last 24 hours, read with the Analytics Engine SQL API.

## Docs brief

From the docs-researcher (December 2026).

**Binding and dataset**

- `"analytics_engine_datasets": [{ "binding": "METRICS", "dataset": "<name>" }]`. The dataset is created on the first
  write: nothing to create remotely, no MCP call.
  [configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#analytics-engine-datasets),
  [get started](https://developers.cloudflare.com/analytics/analytics-engine/get-started/)
- Not inherited: repeat it in the top level, `env.production`, `env.staging`, and in `env.staging.previews` (a binding
  the code uses but a Preview lacks fails the Preview with error 1101; Analytics Engine is a supported Preview binding).
  [environments](https://developers.cloudflare.com/workers/wrangler/environments/#non-inheritable-keys-and-environments),
  [preview resources](https://developers.cloudflare.com/workers/previews/resources/)
- Locally (`wrangler dev`, Vitest) writes are thrown away unless `remote: true`; the binding exists, so tests can call
  it. [configuration](https://developers.cloudflare.com/workers/wrangler/configuration/#analytics-engine-datasets)

**Writing**

- `writeDataPoint({ blobs, doubles, indexes })`: at most 20 blobs, 20 doubles, 1 index (at most 96 bytes), 16 KB of
  blobs, 250 data points per invocation. [limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/)
- It returns at once (void); the runtime writes in the background. Cloudflare's example: "Writes are non-blocking - no
  need to await or use waitUntil()". [example](https://developers.cloudflare.com/workers/examples/analytics-engine/)
  PRD 6.7 and the issue still ask for `ctx.waitUntil()` in request handlers: harmless, and kept (Auto-decision 2).
- Sampling is per index; a constant or low-variety index is fine at this volume. Columns have no names, so the order
  of blobs and doubles is fixed and documented.
  [sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/)
- Workflows: side effects belong inside `step.do()` (code between steps can run again on replay), and time values must
  come from step results, not from `Date.now()` between steps. A retried step can write twice; acceptable for metrics.
  [Rules of Workflows](https://developers.cloudflare.com/workflows/build/rules-of-workflows/#avoid-doing-side-effects-outside-of-a-stepdo).
  Not documented either way: `writeDataPoint` inside a Workflow; it is an ordinary `env` binding.
- In Workers `Date.now()` advances only across I/O, so a step body that times its own awaited outside call measures
  that call. [security model](https://developers.cloudflare.com/workers/reference/security-model/#step-1-disallow-timers-and-multi-threading)

**Querying (SQL API)**

- `POST https://api.cloudflare.com/client/v4/accounts/<account_id>/analytics_engine/sql`, `Authorization: Bearer
<token>` with the permission Account › Account Analytics › Read, body = the SQL text. JSON answer `{ meta, data,
rows }`. From a Worker: account id and token as Worker secrets.
  [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/),
  [querying from a Worker](https://developers.cloudflare.com/analytics/analytics-engine/worker-querying/)
- Columns `blob1..20`, `double1..20`, `index1`, `timestamp`, `_sample_interval`. Counts with `SUM(_sample_interval)`,
  never `COUNT()`; median with `quantileExactWeighted(0.5)(doubleN, _sample_interval)`; window
  `WHERE timestamp > NOW() - INTERVAL '1' DAY`.
  [aggregate functions](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/aggregate-functions/),
  [statements](https://developers.cloudflare.com/analytics/analytics-engine/sql-reference/statements/)
- The SQL API cannot run locally; tests stub `fetch`.
  [Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/)
- Alternative found: the Analytics SQL Workers binding (`"analytics": { "binding": ... }`, `query({ query, params })`,
  no API token, Wrangler 4.145+, remote only, SQL API beta since 2026-10-02, its own dialect).
  [binding](https://developers.cloudflare.com/analytics/sql-api/workers-binding/),
  [changelog](https://developers.cloudflare.com/changelog/post/2026-10-02-sql-api-beta/). Not used (Auto-decision 1).

**Plan and pricing**

- Workers Free: 100,000 data points written and 10,000 read queries a day; data kept 3 months; billing not started.
  [pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/). Each uncached `/api/stats` call is
  one read query, so the route is rate limited.

## Design

### Remote resources

| Resource                                         | Kind          | Where                                    | How                                                                    |
| ------------------------------------------------ | ------------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| Dataset `stash_metrics`                          | Analytics Eng | top level and `env.production`           | none: created by the first write after the CI deploy                   |
| Dataset `stash_metrics_staging`                  | Analytics Eng | `env.staging` and `env.staging.previews` | same                                                                   |
| API token "Stash stats" (Account Analytics Read) | token         | Cloudflare dashboard                     | (manual) slice 8, Ahmad                                                |
| Secrets `STATS_ACCOUNT_ID`, `STATS_API_TOKEN`    | secret        | production, staging, staging previews    | (manual) slice 8, Ahmad, `npx wrangler secret put` (the runner cannot) |

Until the secrets are set, `GET /api/stats` answers 503 `stats_not_configured` (fails closed); writing works without
them. Nothing else is remote; CI deploys the code.

### Bindings and vars in `wrangler.jsonc`

- `analytics_engine_datasets: [{ binding: "METRICS", dataset: "stash_metrics" }]` at the top level and in
  `env.production`; `stash_metrics_staging` in `env.staging` and `env.staging.previews`.
- Var `METRICS_DATASET`: the same dataset name in each place (the SQL names the table; a binding does not expose its
  dataset name). Previews' `vars` gets it next to `AI_GATEWAY`.
- `ratelimits`: `STATS_LIMITER`, 10 a minute, namespace `1013` (top level, production) and `1014` (staging, previews).
- Then `npx wrangler types`.

### Data point (one per link that ends; `src/metrics.ts`)

| Column    | Value                                                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index1`  | `link` (constant; sampling key)                                                                                                                                                                                                 |
| `blob1`   | final status: `done` or `failed`                                                                                                                                                                                                |
| `blob2`   | failure reason code (`errorCode` of the stored error: `http_404`, `blocked_address`, ...; `''` when done)                                                                                                                       |
| `blob3`   | link id                                                                                                                                                                                                                         |
| `blob4`   | where it was written: `workflow`, `save` (queue send failed) or `queue` (last delivery failed)                                                                                                                                  |
| `double1` | total ms: from the Workflow instance's `event.timestamp` to the `record metrics` step (wall time: includes the batch-slot sleep, up to slot × 30 s, and the 10 s Browser Run pause, so it is not work time; the README says so) |
| `double2` | read page ms (`read page`, or `fetch page (fallback)` + `convert page (fallback)`)                                                                                                                                              |
| `double3` | screenshot ms                                                                                                                                                                                                                   |
| `double4` | summary ms (`summarise` + `summarise (fallback)`)                                                                                                                                                                               |
| `double5` | embed ms (`embed` + `embed (title only)`)                                                                                                                                                                                       |
| `double6` | index ms                                                                                                                                                                                                                        |
| `double7` | AI latency ms: `double4 + double5` (the Workers AI calls through AI Gateway)                                                                                                                                                    |

A step that did not run, failed, or has a result without `ms` (cached before this deploy, or a test mock) counts 0.
The order is documented in the module's doc comment and in PROGRESS.md.

Functions (each with a doc comment):

- `linkMetricsPoint(m: LinkMetrics): AnalyticsEngineDataPoint`: builds the point above (pure; unit tested).
- `writeLinkMetrics(dataset, m)`: calls `writeDataPoint`; an exception is logged (`metrics_failed`), never thrown.
- `recordLater(ctx, dataset, m)`: for request and queue handlers: `ctx.waitUntil(...)` around `writeLinkMetrics`.
- `timed(fn)`: runs `fn` and returns its object result with `ms` (elapsed `Date.now()`) added; used inside step bodies.
- `errorCode` and its `ERROR_CODE` regex move from `src/mcp.ts` to `src/error-code.ts` (shared by `get_link` and the
  metrics); `mcp.ts` imports it and re-exports it (`export { errorCode } from './error-code'`), so
  `test/mcp.test.ts`, which imports it from `../src/mcp`, stays unchanged. Behaviour unchanged.

### Workflow (`src/process-link.ts`)

- Step bodies of `read page`, both fallback steps, `summarise`, `summarise (fallback)`, `embed`, `embed (title only)`
  and `index` return their object result plus `ms` (`timed`). `screenshot` returns `{ key, ms }`; a cached or mocked
  plain string key is still accepted (as `fetch page (fallback)` already does). Results stay far under 1 MiB.
- `run()` adds each returned `ms` to a `timings` object; cached results on replay carry the same `ms`, so the numbers
  survive sleeps and restarts.
- After `mark done` (and after `notify done`), or after `markFailed`, one step `record metrics` (retries 2, 1 s,
  timeout 10 s) computes the total from `event.timestamp`, writes the point and returns `{ recorded: <the LinkMetrics> }`
  (tests read it with `waitForStepResult`). A failure after its retries is logged (`metrics_failed`) and never changes
  the link. Status `failed` carries `errorCode(<the error>)`.
- `link_gone` (no row): no data point (nothing was processed).

### Request and queue handlers (`ctx.waitUntil()`)

- `queueLink` (`src/links.ts`, shared by `POST /api/links` and the MCP `save_link`): when the queue send fails and
  `markQueuedLinkFailed` changed the row, `recordLater(ctx, env.METRICS, { linkId, status: 'failed', reason:
'queue_send_failed', source: 'save' })`, all times 0.
- `queue()` (`src/index.ts`) takes its `ctx`; `markIfLastDelivery`, when it changed the row, records the link id,
  `failed`, reason `delivery_failed`, source `queue`, all times 0. Earlier deliveries and rows a Workflow already moved
  on record nothing.

### `GET /api/stats` (`src/stats.ts`, routed in `src/index.ts`)

1. `STATS_LIMITER` keyed by `cf-connecting-ip` (as `SAVE_LIMITER`): over 10 a minute → 429 `too_many_requests`.
2. `STATS_ACCOUNT_ID` or `STATS_API_TOKEN` missing (typed `StatsEnv = Env & { ... ?: string }`, as `AuthEnv`), or
   `METRICS_DATASET` not matching `^[a-z0-9_]+$` → 503 `stats_not_configured`, no outside call.
3. One SQL request (POST, `Bearer` token, 10 s `AbortSignal.timeout`). The SQL is a constant with only the checked
   dataset name in it (no request input):

   ```sql
   SELECT blob1 AS status, SUM(_sample_interval) AS link_count,
     quantileExactWeighted(0.5)(double1, _sample_interval) AS total_ms, ... (double2..double7)
   FROM stash_metrics WHERE timestamp > NOW() - INTERVAL '1' DAY GROUP BY status FORMAT JSON
   ```

4. A non-2xx answer, a timeout, a network error or a body without a `data` array → 503 `stats_unavailable`, logged
   `stats_failed` with the HTTP status or error message only (never the token or account id).
5. 200 `{ window: '24h', counts: { done, failed, total }, medianMs: { total, readPage, screenshot, summary, embed,
index, ai } | null }`, header `cache-control: private, max-age=60`. Counts are rounded integers (values may come back
   as strings; `Number()`); medians come from the `done` row only (every step ran there); `null` without `done` links.

Only `GET` is routed; other methods fall to the 404 like other paths. The page gets no stats panel (not in the issue).

### Decisions and the alternative considered (these go to the decisions log)

- Analytics Engine SQL REST API with a read-only token as a Worker secret (#10): what PRD 6.7 and the issue name, with
  documented median functions. Alternative: the Analytics SQL Workers binding (no token; beta, own dialect).
- Per-step times come from step results (`ms` added inside each step body), the total from `event.timestamp` in the
  `record metrics` step (#10): correct across replays (Rules of Workflows). Alternative: timing around `step.do()`
  outside the steps (0 ms for cached steps after a sleep).
- One data point in its own `record metrics` step, after the final status (#10): a write never duplicates on replay
  and a metrics failure never fails a link. Alternative: write inside `mark done` / `mark failed` (a D1 retry would
  write again, and a metrics error would retry the D1 step).
- Failures before any Workflow (queue send failed, last delivery failed) also write one `failed` point, inside
  `ctx.waitUntil()` (#10): every link that ends counts once, and this is the issue's request-handler write.
  Alternative: Workflow only (those links missing from the counts).
- Datasets per environment: `stash_metrics`, `stash_metrics_staging` (previews share staging's) (#10): staging and
  previews never mix into production numbers, as with every other resource.
- `STATS_LIMITER` 10 a minute per IP (#10): each uncached call is one of the Free plan's 10,000 daily read queries
  and one call with Ahmad's token. Alternative: a KV cache (KV writes are 1,000 a day on Free; the Cache API does not
  work on `workers.dev`).

## Tests (written first)

| Acceptance criterion                                                     | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. One data point per processed link (status, times, AI latency, reason) | `test/metrics.test.ts`: `linkMetricsPoint` puts index `link`, blobs `[status, reason, linkId, source]` and doubles `[total, read, screenshot, summary, embed, index, ai]` in that order, `ai = summary + embed`, `''` reason when done; `writeLinkMetrics` with a fake dataset `{ writeDataPoint: vi.fn() }` writes once; a throwing `writeDataPoint` logs `metrics_failed` and does not throw; `timed` adds `ms` (a number ≥ 0) and keeps the other fields                                                                                                                                                                                                                      |
| 1. (Workflow, done)                                                      | `test/process-link.test.ts`: with step mocks carrying `ms` (read 100, screenshot 200, summarise 300, embed 40, index 5), the `record metrics` result is `{ status: 'done', reason: '', read: 100, screenshot: 200, summary: 300, embed: 40, index: 5, ai: 340, total >= 0 }`; the link ends `done`                                                                                                                                                                                                                                                                                                                                                                               |
| 1. (Workflow, failed)                                                    | `test/process-link.test.ts`: `read page` fails with `HTTP 404` → `record metrics` has `status: 'failed'`, `reason: 'http_404'`, later step times 0; a fallback read adds both fallback `ms`; summary main + fallback `ms` add up                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 1. (Workflow, metrics never fail a link; old results)                    | `test/process-link.test.ts`: `record metrics` mocked to throw → link still `done`, `metrics_failed` logged, and the `notify done` step ran (so the step stays outside the `try`); a mocked plain-string `screenshot` result (old shape) still ends `done` with `screenshot_key` set and screenshot time 0                                                                                                                                                                                                                                                                                                                                                                        |
| 1. (`errorCode` moved)                                                   | `test/mcp.test.ts` unchanged and green (it imports `errorCode` from `../src/mcp`, which re-exports it); `test/metrics.test.ts` imports `errorCode` from `src/error-code.ts` and checks the same codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2. Writes from request handlers use `ctx.waitUntil()`                    | `test/links.test.ts`: a failing queue send with a fake `METRICS` and a fake `ctx` (`waitUntil` spy): one point `failed` / `queue_send_failed` / the link id / `save`, all times 0, written through `waitUntil`; a successful save writes nothing. `test/queue.test.ts`: last failed delivery → one point `delivery_failed` / `queue` through `waitUntil`; earlier deliveries and a row already `processing` → none                                                                                                                                                                                                                                                               |
| 3. `GET /api/stats`: counts and medians, last 24 h, via the SQL API      | `test/stats.test.ts` (fetch spy for `api.cloudflare.com`): one POST to `/accounts/<id>/analytics_engine/sql` with `Authorization: Bearer <token>`; the body has `FROM stash_metrics`, `INTERVAL '1' DAY`, `SUM(_sample_interval)`, `quantileExactWeighted(0.5)`; rows `done` and `failed` (string numbers) → 200 with integer counts, total and medians of the `done` row, `cache-control`                                                                                                                                                                                                                                                                                       |
| 3. (edge cases)                                                          | `test/stats.test.ts`: no `done` row → `medianMs: null`; empty `data` → counts 0; missing secret → 503 `stats_not_configured`, no fetch; API 500, a timeout (the fetch spy rejects at once with a `DOMException` named `TimeoutError`; no real 10 s wait) and a body without `data` → 503 `stats_unavailable`, the token never in a log line; limiter says no → 429; `POST /api/stats` → 404                                                                                                                                                                                                                                                                                      |
| 4. Tests mock the dataset binding; config                                | fakes above; `test/delivery-config.test.ts` (or `config.test.ts`): `METRICS` with `stash_metrics` at the top level and in production, `stash_metrics_staging` in staging and previews; `METRICS_DATASET` equals each dataset; `STATS_LIMITER` 10/60 with 1013 / 1014. The test-writer also updates the existing checks in `test/delivery-config.test.ts` that count six limiters: the previews limiter count (line 484, `toBe(6)` → 7), the list of limiter names and the "all ids differ" size check (line 472, add `STATS_LIMITER`, 6 → 7), the production ids that must not appear in previews (line 485, add `1013`), and `PROD_VALUES` (add `'stash_metrics'` and `'1013'`) |

## Slices

- [x] 1. `src/error-code.ts` (move `errorCode`), `src/metrics.ts` (`linkMetricsPoint`, `writeLinkMetrics`,
      `recordLater`, `timed`); `test/metrics.test.ts` and `test/mcp.test.ts` green.
- [x] 2. `wrangler.jsonc`: `METRICS`, `METRICS_DATASET`, `STATS_LIMITER` in the four places; `npx wrangler types`;
      the config tests green.
- [x] 3. Workflow timings and the `record metrics` step; `test/process-link.test.ts` green.
- [x] 4. `queueLink` and `queue()` writes through `ctx.waitUntil()`; `test/links.test.ts` and `test/queue.test.ts` green.
- [x] 5. `src/stats.ts` and the route; `test/stats.test.ts` green.
- [x] 6. README: the `/api/stats` route and the metrics columns. PROGRESS.md: a "15. Analytics Engine: built (#10)"
      section, the decisions log lines (Design), the Commands for Ahmad rows, a demo step 4e (`/api/stats`).
- [x] 7. `npm run check` and `npm test -- --run` green.
- [ ] 8. (manual) Ahmad: create the API token and set the two secrets in production, staging and the staging
      previews (Commands for Ahmad), then check `/api/stats` on the live URL.

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 15 (#10)  | No resource to create: the datasets `stash_metrics` and `stash_metrics_staging` appear with the first data point after the CI deploy; `STATS_LIMITER` (1013, 1014) is config                                                                                                                                                                                |
| 15 (#10)  | Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom token "Stash stats": Account › Account Analytics › Read, limited to your account, nothing else                                                                                                                                                                                       |
| 15 (#10)  | After the CI deploy: `npx wrangler secret put STATS_API_TOKEN --env production` (the token) and `npx wrangler secret put STATS_ACCOUNT_ID --env production` (the account id from `npx wrangler whoami`); the same two with `--env staging` and with `npx wrangler preview base-config secret put <NAME> --env staging`. Until then `/api/stats` answers 503 |
| 15 (#10)  | After the secrets: save a link, wait until it is `done` (a minute or two for the data point to show), then `curl -s https://stash-edge.aqasim81.workers.dev/api/stats`: `counts.done` ≥ 1 and `medianMs` filled. Save a URL that answers 404: `counts.failed` goes up                                                                                       |
| 15 (#10)  | Locally: add `STATS_ACCOUNT_ID` and `STATS_API_TOKEN` to the local secrets file to try `/api/stats` with `npm run dev` (it reads the remote production dataset; local writes are thrown away)                                                                                                                                                               |

## Risks and open questions

- `writeDataPoint` inside a Workflow is not documented either way. Expected to work (ordinary binding). If the live
  check shows no `workflow` points, write them from the `record metrics` step through a Service Binding or move the
  write to the queue consumer (follow-up).
- Times are 0 for steps that did not run or whose result was cached before this deploy; medians use only `done` rows,
  where a 0 can still come from a summary that failed twice (the link ends `done` without a summary). Small skew,
  accepted.
- A `record metrics` step that writes and then times out could write twice; the docs accept duplicates for metrics.
- `/api/stats` is public until Access (milestone 12): it shows counts and times only, no URLs or titles. Many IPs
  could still use read queries and Ahmad's API rate limit (shared by his tokens); the token is read-only analytics.
- Data points take a short time to be queryable; a check right after a save can show nothing yet.
- `STATS_ACCOUNT_ID` is a secret, not a var, because the account id is kept as a secret in GitHub too.

## Auto-decisions

1. **SQL REST API with a token, not the Analytics SQL Workers binding.** Why: PRD 6.7 and the issue name the
   Analytics Engine SQL API; its median functions are documented; the binding is beta with its own dialect and no
   local mock story. Alternative: the binding (no token for Ahmad to create, nothing secret in the Worker).
2. **`ctx.waitUntil()` kept around request-handler writes**, although `writeDataPoint` is non-blocking. Why: the issue
   and PRD 6.7 ask for it and it costs nothing. Alternative: call it directly and note in PROGRESS.md that the PRD
   wording is stricter than needed.
3. **Request-handler writes = the two pre-Workflow failure paths** (queue send failed; last delivery failed). Why:
   "one data point per processed link" stays true for links that never reach a Workflow. Alternative: a data point per
   save request (a different event; mixes with the per-link counts).
4. **`STATS_LIMITER` 10 a minute per IP and no cache.** Why: protects the 10,000 daily read queries; KV writes are
   limited on Free and the Cache API does nothing on `workers.dev`. Alternative: a KV cache of 60 s.
5. **Account id as a Worker secret** (`STATS_ACCOUNT_ID`), not a var. Why: it is a GitHub secret already; nothing
   about the account goes into the public repo. Alternative: a var in `wrangler.jsonc` (one secret fewer).
6. **No stats panel on the page.** Why: not in the issue or PRD 6.7. Alternative: a small panel (follow-up if wanted).
7. **Build: the Workflow's reason code strips an error class prefix first** (`NonRetryableError: HTTP 404` →
   `http_404`), in `src/process-link.ts`; `errorCode` itself is unchanged, so `get_link` behaves as before. Why: a step
   error can reach `run()` with its class name in front (as `BROWSER_RUN_FAILED` already allows). Alternative: strip
   the prefix inside `errorCode` (changes the MCP tool's codes).
8. **Build: `record metrics` calls `writeDataPoint` directly, not `writeLinkMetrics`.** Why: a throw must reach
   `step.do()` so the step retries; after its retries `recordMetrics` logs `metrics_failed`. `writeLinkMetrics`
   (never throws) is for `recordLater` in the handlers. Alternative: `writeLinkMetrics` in the step (no retries).
9. **Build: `stats_failed` logs the HTTP status, or the error's name (`TimeoutError`, `TypeError`) for a thrown
   fetch, not its message.** Why: a runtime's network error message can include the request URL, which holds the
   account id. Alternative: the message (the plan's wording), with the risk above.
10. **Build: lint-only edits to the committed tests.** Once `wrangler types` added the new bindings to `Env`, ESLint
    flagged the test-writer's `as` casts as unnecessary (`eslint --fix` removed them in `test/links.test.ts`,
    `test/metrics.test.ts`, `test/queue.test.ts`), and `expect.any(Number)` in the `timed` test was an unsafe `any`
    (now `ms: result.ms` plus a `typeof` check). No assertion was weakened.
11. **Ship: SQL aliases `link_count` and `<key>_ms`** instead of `count` and bare keys like `index` (reviewer
    suggestion). Why: `count` is a function name and `index` a keyword; Analytics Engine SQL runs only remotely, so a
    parser rejection would show up only as a constant 503 in production. Alternative: keep the plan's `count` and
    rely on the manual live check.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES

Must fix:

1. Existing config tests will go red in slice 2 and the plan does not say who updates them. `test/delivery-config.test.ts`
   line 484 expects exactly 6 limiters in previews (`ids.length).toBe(6)`), the uniqueness test (line 472) lists six
   names and checks `size === 6`, and line 485 lists the production ids. Add to the Tests table (row 4) that the
   test-writer updates these to seven limiters with `STATS_LIMITER` (1013 must not appear in previews), and adds
   `'stash_metrics'` and `'1013'` to `PROD_VALUES`, so the "no production value in previews" check covers the new keys.
2. `errorCode` move vs. "`test/mcp.test.ts` unchanged": that test imports `errorCode` from `../src/mcp`. State that
   `src/mcp.ts` re-exports it (`export { errorCode } from './error-code'`), or that the test-writer changes the import;
   and that the `ERROR_CODE` regex moves with it.

Suggestions:

- The `recordLater` examples for `queueLink` and `markIfLastDelivery` omit `linkId` (blob3); say that pre-Workflow
  points carry the link id, all times 0 and source `save`/`queue`, and add a unit test for `timed` (adds `ms`, keeps
  the other fields).
- Document that `double1` (total) includes the batch-slot sleep (up to slot x 30 s) and the 10 s pacing sleep, so the
  median total is not "work time"; consider naming it so in the README.
- In the `record metrics` failure test, also assert the step ran after `notify done` (order), so a later refactor
  cannot move it inside the `try`.
- Stats timeout test: have the fetch spy reject with a `DOMException` named `TimeoutError`, not wait 10 s.

Checked and fine: every acceptance criterion has design, test and slice; scope matches PRD 6.7 (no UI panel); Rules
of Workflows (write in its own step, times from step results, results tiny); bindings repeated in all four blocks
incl. previews (Analytics Engine is a Preview binding); SQL (`SUM(_sample_interval)`, `quantileExactWeighted(0.5)(x,
_sample_interval)`, `INTERVAL '1' DAY`) matches current docs; existing Workflow tests mock every changed step, so
adding `ms` does not break their `toEqual` checks; secrets and token are manual for Ahmad; no remote command is run.

### Plan review 2 (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

Must fix: none.

Checked against the code:

- Must-fix 1 resolved: Tests row 4 names every check in `test/delivery-config.test.ts` that counts six limiters
  (line 472 list and `size` 6, line 484 `toBe(6)`, line 485 production ids) and adds `'stash_metrics'` and `'1013'` to
  `PROD_VALUES` (line 91). The leaf check is an exact match, so `stash_metrics_staging` in previews does not trip it.
- Must-fix 2 resolved: `src/mcp.ts` re-exports `errorCode` and `ERROR_CODE` moves with it; `test/mcp.test.ts` line 3
  imports from `../src/mcp` and its cases (`HTTP 404` → `http_404`, `queue_send_failed`, `delivery_failed`) match the
  reason codes the plan writes.
- `src/process-link.ts`: `notifyOrLog(..., 'done')` is already outside the `try` (line 160), so `record metrics` after
  it cannot fail a link; on the failed path it follows `markFailed`'s `finally`. The fallback `fetch page` string
  result is already handled (line 255). `markQueuedLinkFailed` returns a boolean, and `queueLink` and the `queue()`
  handler both have a `ctx`, so "only when the row changed" and `ctx.waitUntil()` can be built as written.
- All four suggestions from review 1 are in the Design and Tests table.

Suggestions (optional):

- Also update the titles of the tests at lines 472 and 482 ("six limiters", the id list) so they still describe the
  checks.
- `record metrics` needs a log-and-continue wrapper like `notifyOrLog`; reusing that pattern keeps `run()` short.
