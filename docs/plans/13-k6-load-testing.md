# Plan: [18] Load testing with k6 (#13)

Status: approved (auto: plan-reviewer PLAN OK) <!-- draft → reviewed → approved (only Ahmad sets approved; an automated run sets `approved (auto: plan-reviewer PLAN OK)`) -->
Branch: feat/13-k6-load-testing
Spec: PRD.md section 6.10 (and 12, "Load tests can trip my own rate limits and spend Browser Run and AI quota")

## Goal

Two k6 scripts in `load/` that Ahmad runs from his laptop against a pull request preview (staging bindings, Turnstile
test keys): `read.js` ramps to 50 virtual users and holds them for 2 minutes on `GET /api/links` and `GET /api/search`;
`save.js` shows `POST /api/links` answering 429 once the 20-saves-a-minute limiter is used up. `docs/load-report.md`
holds p95 latency, error rate and the 5xx count against the targets (p95 under 300 ms for `GET /api/links`, no 5xx).
As with `npm run eval`, this issue ships the scripts, their offline tests and a "Not run yet" report. The real run is
Ahmad's step: it needs k6 on his machine and a live preview.

## Docs brief

From the docs-researcher (2026-12-21).

- **Rate Limiting binding:** limits are "approximate and apply separately in each Cloudflare location". Each check
  uses a local count and counts sync in the background, so requests "can exceed your configured threshold". The docs
  give no bound on the overshoot. `simple.period` must be 10 or 60. The docs advise against IP addresses as keys; that
  is advice, not a rule (our single-owner app keys saves by `cf-connecting-ip`, unchanged here).
  [rate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  → `save.js` cannot assert a 429 on exactly save 21. It asserts that 429s come, and reports the position (1-based request
  number) of the first one.
- **Turnstile test keys:** the always-pass test secret `1x0000000000000000000000000000000AA` accepts only the dummy
  token `XXXX.DUMMY.TOKEN.XXXX`; production secrets reject it. A passing test siteverify returns
  `hostname: "example.com"` (`src/turnstile.ts` checks no hostname or action, so nothing changes).
  [testing](https://developers.cloudflare.com/turnstile/troubleshooting/testing/),
  [server-side validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)
- **Workers Previews:** "Preview URLs are public by default" (Access is opt-in). The only documented limits are 100
  previews per Worker and 100 deployments per preview; there are no documented request limits.
  [previews](https://developers.cloudflare.com/workers/previews/). Our previews bind staging's `SAVE_LIMITER`
  namespace `1002` and `SEARCH_LIMITER` `1004`, so the preview and staging share those counts. Staging gets almost no
  traffic, so this is fine for the test.
- **DDoS protection:** HTTP DDoS protection is always on, and its generic rules "may also trigger on unusually high
  volumes of legitimate traffic" (rate-limit or challenge).
  [rule categories](https://developers.cloudflare.com/ddos-protection/managed-rulesets/http/rule-categories/).
  No Cloudflare page covers load testing a Worker on `workers.dev`, or says whether 50 virtual users from one IP trip
  these rules. **Not confirmed by the docs**; the scripts count anything other than 200/429 (see Design) so a
  challenge shows in the report.
- **Workers Free limits** for one run (up to about 14,000 requests: about 7,100 iterations of 2 requests; corrected in review):
  - Workers: 100,000 requests a day (then error 1027); 10 ms CPU per request, and waiting on D1, KV or fetch does
    not count. [limits](https://developers.cloudflare.com/workers/platform/limits/)
  - D1: 5M rows read a day, enforced since 2026-09-01. About 7,100 list calls × 50 rows = 0.35M.
    [pricing](https://developers.cloudflare.com/d1/platform/pricing/)
  - KV: 100,000 reads a day. [limits](https://developers.cloudflare.com/kv/platform/limits/)
  - Workers AI: 10,000 neurons a day. `SEARCH_LIMITER` (10 misses a minute per IP) keeps embeddings to about 20 a
    run. [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
- **k6** ([docs](https://grafana.com/docs/k6/latest/)):
  - `options.stages: [{ duration, target }]` is the `ramping-vus` shortcut.
    [ramping-vus](https://grafana.com/docs/k6/latest/using-k6/scenarios/executors/ramping-vus/)
  - Thresholds on a tagged sub-metric: `'http_req_duration{name:links}': ['p(95)<300']`. Tag a request with
    `http.get(url, { tags: { name: 'links' } })`. [thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/),
    [tags](https://grafana.com/docs/k6/latest/using-k6/tags-and-groups/)
  - `http.setResponseCallback(http.expectedStatuses(200, 429))` marks those statuses as expected, so they do not count
    in `http_req_failed`.
    [set-response-callback](https://grafana.com/docs/k6/latest/javascript-api/k6-http/set-response-callback/)
  - `__ENV.BASE_URL` comes from `k6 run -e BASE_URL=...`.
    [environment variables](https://grafana.com/docs/k6/latest/using-k6/environment-variables/)
  - `handleSummary(data)` returns `{ '<path>': text, stdout: text }` and overwrites existing files. `textSummary`
    comes from the jslib `https://jslib.k6.io/k6-summary/0.0.2/index.js`.
    [custom summary](https://grafana.com/docs/k6/latest/results-output/end-of-test/custom-summary/)
  - `check()` alone never fails a run; a threshold does. `Counter` and `Rate` from `k6/metrics` are created in init
    context. [checks](https://grafana.com/docs/k6/latest/using-k6/checks/),
    [custom metrics](https://grafana.com/docs/k6/latest/using-k6/metrics/create-custom-metrics/)
  - `exec.test.abort(reason)` (from `k6/execution`) ends the run with exit code 108; `fail()` ends only the iteration.
    An error thrown in init context stops k6 before any request.
    [k6-execution](https://grafana.com/docs/k6/latest/javascript-api/k6-execution/)
  - Scripts are ES modules. Local imports need the full file name (`./lib.js`); there is no Node resolution and no
    `fs`. [modules](https://grafana.com/docs/k6/latest/using-k6/modules/)
  - Install on macOS: `brew install k6`. [install](https://grafana.com/docs/k6/latest/set-up/install-k6/)

## Design

No binding, no migration, no change to `src/` or `wrangler.jsonc`. No Cloudflare resource is created.

### Files

- `load/lib.js` (new): pure helpers with no k6 imports, so Vitest can import and test them. Each has a short doc comment.
  - `targetUrl(env)` returns the base URL from `env.BASE_URL` (no trailing slash). It throws, with a message that says
    what to pass, when the URL is missing, is not `https:`, has a path, or its host does not match
    `^pr-\d+-stash-edge-staging\.[a-z0-9-]+\.workers\.dev$`, the pull request preview pattern (Workers Previews alias
    `pr-<n>` of `stash-edge-staging`). A second, explicit `ALLOW_TARGET=staging` lets
    `stash-edge-staging.<subdomain>.workers.dev` through too (the staging Worker, same test keys). Production
    (`stash-edge.<subdomain>.workers.dev`), localhost and any other host are always refused (PRD 6.10: "only against
    my own preview deployment").
  - `SEARCH_QUERIES`: 3 fixed plain-word queries (`cloudflare workers`, `storage`, `workflows`), each matching links
    from `docs/CHECKLIST.md` that Ahmad saves first.
  - `searchUrl(base, query)`: `${base}/api/search?q=${encodeURIComponent(query)}` (`cloudflare workers` has a space).
  - `isServerError(status)`: true for 500 to 599, and for status 0 (no response: network error or timeout).
  - `readReport(data)` turns the k6 summary `data` into the Markdown rows of the `read.js` table: one row per
    endpoint (`links`, `search`) with requests (`data.metrics['http_reqs{name:<n>}'].values.count`), p95
    (`data.metrics['http_req_duration{name:<n>}'].values['p(95)']`), error rate
    (`data.metrics['http_req_failed{name:<n>}'].values.rate`) and 5xx
    (`data.metrics['server_errors{name:<n>}'].values.count`), plus a result column: `links` passes when p95 < 300 and 5xx = 0; `search` passes when 5xx = 0
    (no latency target, its p95 is reported). A missing metric counts as 0 (count, rate) or "n/a" (p95, then "fail"
    for `links`).
  - `saveCounts(data)` reads `{ accepted, limited, other, serverErrors, firstLimitedAt }` from `data.metrics`
    (`accepted`, `limited`, `other`, `server_errors` counters, `values.count`, missing = 0; `first_limited_at` Trend,
    `values.min`, missing = `null`).
  - `saveRunResult(counts)` returns the counts plus `passed`: at least one 429, `firstLimitedAt` not `null`, no 5xx and
    `accepted` ≥ 1. Overshoot past 20 is allowed and reported (Docs brief).
  - `saveReport(data)` = `saveRunResult(saveCounts(data))` as the Markdown row of the `save.js` table (accepted,
    limited, other, first 429 at, 5xx, result).
  - Every export has JSDoc `@param` / `@returns` types (also the required doc comment), so the type-aware ESLint rules
    on `test/load.test.ts` see typed values, not `any` (`allowJs`, `checkJs: false`).
  - Why per-endpoint thresholds: k6 puts a tagged sub-metric into the summary `data` only when a threshold names it.
- `load/read.js` (new):
  - `options`: `stages` 30 s to 50 VUs, 2 min at 50, 15 s to 0. Thresholds (each sub-metric `readReport` reads is
    named, so it reaches `data.metrics`):
    - `'http_req_duration{name:links}': ['p(95)<300']` (the target), `'http_req_duration{name:search}': ['max>=0']`
      (always true; makes the search p95 visible);
    - `'http_reqs{name:links}': ['count>=0']`, `'http_reqs{name:search}': ['count>=0']`;
    - `http_req_failed: ['rate<0.01']`, `'http_req_failed{name:links}': ['rate<0.01']`,
      `'http_req_failed{name:search}': ['rate<0.01']`;
    - `server_errors: ['count==0']`, `'server_errors{name:links}': ['count==0']`,
      `'server_errors{name:search}': ['count==0']`.
  - Init: `const base = targetUrl(__ENV)` (a bad target stops k6 before any request),
    `http.setResponseCallback(http.expectedStatuses(200, 429))`, `Counter('server_errors')`, `Counter('limited')`.
  - `setup()`: one `GET searchUrl(base, query)` per `SEARCH_QUERIES` entry, 3 searches, below `SEARCH_LIMITER`'s 10
    a minute. This warms the KV cache (5 minutes; the whole run takes 2 min 45 s). It calls `exec.test.abort` when an
    answer is not 200 or has no results: "Save the sample links on the preview first and wait until they are done."
    Answers without results are never cached (PROGRESS, note for issue 18). The setup requests carry no `name` tag on
    purpose: they count in the overall `http_req_failed` but stay out of the per-endpoint rows.
  - `default()`: `GET ${base}/api/links` (tag `name: links`), then `GET searchUrl(base, query)` with a query picked by
    `__ITER % SEARCH_QUERIES.length` (tag `name: search`). After each response: `check` (status 200 or 429),
    `serverErrors.add(isServerError(status) ? 1 : 0, { name })` and `limited.add(status === 429 ? 1 : 0, { name })`.
    Adding 0 as well as 1 makes sure each counter has samples and shows in the summary. Then `sleep(1)`.
  - `handleSummary(data)` returns `stdout: textSummary(data)` and `'/tmp/stash-load-read.md': readReport(data)`.
- `load/save.js` (new):
  - `options`: `scenarios: { save: { executor: 'shared-iterations', vus: 1, iterations: 40, maxDuration: '1m' } }`
    (k6 has no top-level `executor` or `maxDuration`), no sleep (40 saves in well under a minute). Thresholds:
    `limited: ['count>0']`, `server_errors: ['count==0']`. It sets
    `http.setResponseCallback(http.expectedStatuses(200, 201, 429))` so the expected 429s do not count in `http_req_failed`; the pass rule rests on the counters, not on
    `http_req_failed`.
  - Each iteration sends `POST /api/links` with JSON `{ url: 'https://example.com/', token: 'XXXX.DUMMY.TOKEN.XXXX' }`
    and expects 200, 201 or 429. It is always the same URL, so normally one link and one Workflow are made on staging
    (PRD 12: "save path only to prove the 429"). A 403 means the preview is not on the test secret, and the script
    aborts with that message.
  - Counters `accepted`, `limited`, `other` and `server_errors`: each request adds 1 to its own counter and 0 to the
    others, so every counter has samples. A VU-local `sent` number and a `seenLimit` flag (one VU, so `sent` follows the
    send order) record the 1-based position of the first 429 once in the Trend `first_limited_at`. When no 429 comes,
    the Trend has no sample and `saveCounts` returns `null` for it, so the report says "fail".
  - `handleSummary(data)` returns `stdout: textSummary(data)` and `'/tmp/stash-load-save.md': saveReport(data)`.
- First lines for ESLint's `no-undef` (the config declares no globals for `.js`; `eslint.config.mjs` stays as it is):
  `lib.js` `/* global URL */`, `read.js` `/* global __ENV, __ITER */`, `save.js` `/* global __ENV */`. `console` is
  not used.
- `docs/load-report.md` (new): a "Not run yet" report with:
  - the targets (p95 under 300 ms for `GET /api/links`, no 5xx) and the target rule (pull request preview, Turnstile
    test keys);
  - the run commands;
  - empty tables to fill: `read.js` (endpoint, requests, p95, error rate, 5xx, target, result) and `save.js`
    (accepted, limited, first 429 at, 5xx, result);
  - a "Notes" section for the k6 version used (the `k6-summary` jslib 0.0.2 import depends on it), where the run came
    from, the staging link count, DDoS challenges or anything unusual.
- `load/README.md` (new, short): what each script does, the commands, and the refusal rules for the target.
- `PROGRESS.md`: Commands for Ahmad rows (below), a short "18. Load testing: built (#13)" section, and a demo script
  step.

### Request flow under load

`GET /api/links` reads the newest 50 rows from D1 (staging). `GET /api/search` answers from KV for the 3 warmed
queries. A miss (KV not yet visible in another location) is limited to 10 a minute per IP and answers 429 after that,
which the run counts as expected (`limited`) and keeps out of `http_req_failed`. The search p95 is therefore
reported, not judged. Nothing in the read path calls Browser Run, and Workers AI is called at most about 20 times a run.

### Decisions (for the decisions log)

- Target guard in the scripts: only a `pr-<n>-stash-edge-staging` preview host, or staging with an explicit
  `ALLOW_TARGET=staging`. A typo cannot load-test production. Alternative: trust the `BASE_URL` given.
- `save.js` asserts "429s come" and reports the position of the first, instead of "429 at exactly 21". The binding
  counts approximately, per location (Docs brief). Alternative: an exact assertion, which can fail on a correct limiter.
- One fixed URL for every save (`https://example.com/`): the limiter runs before Turnstile and the duplicate check, so
  each request still counts, and staging processes at most one link. Alternative: unique URLs per save (up to 20
  Workflows with Browser Run and AI calls).
- The search cache is warmed in `setup()` with 3 queries, and 429 is an expected status: one IP's 50 virtual users
  would otherwise be limited by `SEARCH_LIMITER` and count as failures. Alternative: a separate search scenario at
  under 10 requests a minute (then search is not under load at all).
- Pure helpers in `load/lib.js`, tested with Vitest; the k6 glue is checked by text tests. Alternative: text tests
  only.
- Report rows are written to `/tmp` by `handleSummary`, and Ahmad pastes them into `docs/load-report.md`. Nothing is
  written into the repo by a run. Alternative: the scripts overwrite the report (two scripts, one file; the second
  run would erase the first).

## Tests (written first)

`test/load.test.ts`: it imports `../load/lib.js` for behaviour, plus `../load/read.js?raw`, `../load/save.js?raw` and
`../docs/load-report.md?raw` for the k6 glue and the report (k6 modules cannot run in the Workers pool). Text tests use
regular expressions that allow any whitespace and either quote style, so Prettier's layout does not break them. Fake
summaries in the tests use the exact `data.metrics` key shape of Design (for example
`'http_req_duration{name:links}': { values: { 'p(95)': 250 } }`).

| Acceptance criterion                                                                                     | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `load/read.js`: ramp to 50 VUs for 2 minutes on `GET /api/links` and `GET /api/search`                   | `read.js`: a stage with `target: 50` and `duration: '2m'`; it requests `/api/links` with tag `name: 'links'` and calls `searchUrl` with tag `name: 'search'`; threshold `http_req_duration{name:links}` `p(95)<300`, and each sub-metric key `readReport` reads (`http_req_duration{name:search}`, `http_reqs{name:links}`, `http_reqs{name:search}`, `http_req_failed{name:links}`, `http_req_failed{name:search}`, `server_errors{name:links}`, `server_errors{name:search}`); it uses `expectedStatuses(200, 429)` |
| Run only against our own preview with Turnstile test keys (issue text, PRD 6.10)                         | `targetUrl`: accepts `https://pr-12-stash-edge-staging.aqasim81.workers.dev` (and strips a trailing `/`); refuses missing, `http:`, a path, `stash-edge.aqasim81.workers.dev`, `localhost`, another domain; staging only with `ALLOW_TARGET: 'staging'`. Both scripts call `targetUrl(__ENV)`; `save.js` sends `XXXX.DUMMY.TOKEN.XXXX`                                                                                                                                                                                |
| `load/save.js`: shows the limiter answering 429 after 20 saves a minute                                  | `saveRunResult`: 20 accepted, 20 limited, first at 21 → `passed`; 23 accepted, first at 24 → `passed` (overshoot allowed); 0 limited, first `null` → not passed; one 5xx → not passed; 0 accepted → not passed. `saveCounts` with a fake summary without `first_limited_at` (and without `limited`) → `firstLimitedAt: null`, `limited: 0`; `saveReport` of it → "fail". `save.js`: 40 iterations, one VU, the same URL each time, threshold `limited` `count>0`, the Trend `first_limited_at`                        |
| `docs/load-report.md`: p95 latency and error rate; targets p95 under 300 ms for `GET /api/links`, no 5xx | report text: has "p95", "error rate", "300 ms", "5xx", a `GET /api/links` and a `GET /api/search` row, a `save.js` table, the two `k6 run` commands. `readReport` with a fake summary (links p95 250, rate 0, 5xx 0) → `links` row "pass"; p95 320 → "fail"; one 5xx on `search` → `search` row "fail"; no `http_req_duration{name:links}` key → "n/a" and "fail". `saveReport` → the first 429 position and pass/fail                                                                                                |
| No 5xx (counted, not hidden by expected statuses)                                                        | `isServerError`: 500, 503, 599, 0 → true; 200, 429, 403 → false                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Search queries reach the API intact                                                                      | `searchUrl('https://x', 'cloudflare workers')` → `https://x/api/search?q=cloudflare%20workers`; `SEARCH_QUERIES` has 3 entries (under `SEARCH_LIMITER`'s 10 a minute)                                                                                                                                                                                                                                                                                                                                                 |

## Slices

- [x] 0. (manual, done: #50 merged as e43d4f2, which added `load/` to `ALLOWED_PATHS_RE` and the rule 6 code pattern) Prerequisite, Ahmad, before the build stage: add `load/` to `ALLOWED_PATHS_RE` in
      `scripts/auto/run_issue.sh`, and to the code pattern in `.claude/hooks/commit-gate.mjs` (recommended, so
      `load/*.js` is committed only after simplify and review, rule 6), on `main`, like the "chore(runner): allow eval/" change (#47). Sessions cannot
      edit the runner. Without it the ship stage's commit of `load/*` stops the run ("committed files outside the
      allowed paths"). Both apply: the plan stage ends BLOCKED for it, and the build stage checks the pattern
      again first as a backstop and ends with `BLOCKED: runner does not allow load/` while it is missing
      (Auto-decision 6).
- [x] 1. `load/lib.js`: `targetUrl`, `SEARCH_QUERIES`, `searchUrl`, `isServerError`, `readReport`, `saveCounts`,
      `saveRunResult`, `saveReport`, each with JSDoc types; the `test/load.test.ts` cases for them pass. The text
      tests on `read.js`, `save.js` and the report stay red until slices 2 and 3 (expected in this flow).
- [x] 2. `load/read.js` and `load/save.js` as in Design; the text tests pass; `npm run check` is green (ESLint
      `no-undef` with the `/* global */` line, Prettier).
- [x] 3. `docs/load-report.md` ("Not run yet", tables, commands), `load/README.md`, PROGRESS.md (section 18 built,
      demo step, decisions log lines); the report tests pass.
- [ ] 4. (manual) Ahmad: install k6, run both scripts against a pull request preview, fill in `docs/load-report.md`
      (Commands for Ahmad).

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 18 (#13)  | **Before the build stage of #13:** add `load/` to `ALLOWED_PATHS_RE` in `scripts/auto/run_issue.sh` and to the code pattern of `.claude/hooks/commit-gate.mjs` (recommended, rule 6), commit on a branch, pull request, merge (as #47 did for `eval/`); then run #13 again. The plan stage stopped with `BLOCKED` for this                                                                                                                                                                          |
| 18 (#13)  | No remote resource to create (k6 runs on your machine against an existing preview)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 18 (#13)  | Before the run: `brew install k6`. The staging setup of #3 is done (`STAGING_ENABLED`, `TURNSTILE_SECRET` test secret for staging and previews). Open any pull request and approve its `preview` run; note the URL `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev`. On that URL save the first three sample links of `docs/CHECKLIST.md` and wait until they are `done` (search needs results). If `https://example.com/` shows as `failed` there, expect one more Workflow from `save.js` |
| 18 (#13)  | `k6 run -e BASE_URL=https://pr-<n>-stash-edge-staging.aqasim81.workers.dev load/read.js` (about 3 minutes, up to about 14,000 requests), then, a minute later, `k6 run -e BASE_URL=<same> load/save.js`. Paste `/tmp/stash-load-read.md` and `/tmp/stash-load-save.md` into `docs/load-report.md`, note any challenge or unusual status under Notes, commit the report on a branch and open a pull request                                                                                          |
| 18 (#13)  | If `read.js` misses the 300 ms target or shows 5xx: open an issue with the report. If many requests are challenged (DDoS protection), note it and lower the target VUs only after recording that run                                                                                                                                                                                                                                                                                                |

## Risks and open questions

- The DDoS protection may challenge 50 virtual users from one IP (not documented either way). Those responses are
  neither 200 nor 429: they count in `http_req_failed` and show in the report, so nothing is hidden. Recorded under
  Notes.
- The limiter's overshoot is not bounded by the docs. 40 saves leave room for 20 over the limit; if no 429 comes,
  `save.js` fails and the report says so (a real finding, not a script bug).
- Latency from Ahmad's laptop includes his network. The p95 target is measured as the client sees it, which is what
  PRD 6.10 asks; the report names the place the run came from.
- Staging D1 may hold fewer than 50 links, so `GET /api/links` reads fewer rows than in production. The report
  states the link count.
- The runner allows commits only under the paths in `ALLOWED_PATHS_RE` (`scripts/auto/run_issue.sh`), and `load/` is
  not one of them; PRD 6.10 and the issue name `load/`. Prerequisite slice 0 and Auto-decision 6 (OPEN).
- The previews share staging's limiter namespaces; a run also limits staging for that IP for a minute.
- If `https://example.com/` is `failed` on staging, the first save queues it again under a new id. The following saves
  see a fresh `queued` row and return it as it is. Only if that Workflow failed again within the same few seconds
  could a later save queue it once more. That costs at most a couple of extra Workflows on staging, so it is accepted.
  The "before the run" command asks Ahmad to check its state in the preview's list.

## Auto-decisions

1. **The 429 assertion is "429s come after about 20 accepted saves", not "exactly at save 21".** Why: the docs call the
   Rate Limiting binding approximate and per location, so an exact assertion can fail on a correct limiter. The
   issue's wording ("429 after 20 saves a minute") still holds, and the report shows the real position. PRD 6.10 is
   not changed. Alternative: change PRD 6.10's wording (needs Ahmad), or move the limiter to a Durable Object for an
   exact count (scope change).
2. **The scripts refuse any target but a `pr-<n>-stash-edge-staging` preview (staging only with `ALLOW_TARGET=staging`).**
   Why: PRD 6.10 says "only against my own preview deployment", and a guard in code is safer than a note.
   Alternative: no guard.
3. **The report ships as "Not run yet", and the run is a manual slice.** Why: k6 is not installed in the runner, the
   runner may not reach a live preview, and remote load is Ahmad's call (same pattern as `npm run eval`, #7). The
   pull request still closes the issue; the filled report follows in Ahmad's own pull request. Alternative: block
   the issue until Ahmad has run it.
4. **No new rate limiter namespaces for previews.** Why: sharing staging's `1002`/`1004` only affects staging for one
   minute from Ahmad's IP, and new namespaces mean `wrangler.jsonc` changes outside this issue's scope. Alternative:
   own preview namespaces (the docs-researcher's suggestion).
5. **Search p95 is reported, not given a target.** Why: PRD 6.10 sets a target only for `GET /api/links`, and search
   answers depend on the KV cache and the limiter. Alternative: invent a search target.

6. **RESOLVED (#50): the scripts stay in `load/`, and Ahmad allowed `load/` in the runner first.** Why: PRD 6.10 and the issue's
   acceptance criteria name `load/read.js` and `load/save.js`, and the runner's `ALLOWED_PATHS_RE` would stop the
   ship stage's commit. Sessions cannot change `scripts/auto/`. So the plan stage ends with
   `BLOCKED: runner does not allow load/`; the run continues after Ahmad's one-line runner change on `main`.
   Alternative: put the scripts under `docs/load/` or `test/load/` (allowed paths), which changes the paths the issue
   and PRD 6.10 name, so it needs Ahmad's decision as well.

7. **Build: the three slices were built together, then tested.** Why: `test/load.test.ts` imports `read.js`, `save.js`
   and the report with static `?raw` imports, so the file cannot load (and no `lib.js` test can run) until all three
   exist. Alternative: placeholder files in slice 1.
8. **Build details left open by the plan.** `save.js` counts a 5xx only in `server_errors`, not also in `other`
   (`other` = neither 200/201, 429 nor 5xx). `targetUrl` also refuses a port, query, fragment or credentials in
   `BASE_URL` (a bare origin only). `read.js`'s `setup()` aborts when an answer is not 200 or its `results` array is
   empty. Report rows: p95 rounded to whole ms, error rate in percent with 2 decimals, a missing first 429 shown as
   `none`; the report's `save.js` table has an `Other` column to match `saveReport`.

9. **Ship review: `targetUrl` checks `BASE_URL` with a regular expression instead of `new URL()`.** Why: the reviewer
   found that k6's runtime has no global `URL` (confirmed by the docs-researcher: only the jslib `url/1.0.0`; grafana/k6
   #991 closed as not planned), so every valid preview would have been refused. Tests unchanged. Alternative: import
   the jslib `URL` in `read.js` and `save.js` and pass it in. The `k6-summary` jslib stays at `0.0.2`, the version the
   k6 custom-summary docs still use (`0.1.0` exists, without release notes); k6 is now 2.x, so Ahmad notes the version.

10. **Code review: a `read.js` row also needs an error rate under 1%; search also fails above 10% 429s; the target
    host is pinned to the `aqasim81` subdomain.** Why: a fast 401/403 on every request (for example behind Access)
    passed with no 5xx; a search run that was mostly 429 passed too; and any account's `pr-<n>-stash-edge-staging`
    Worker passed the guard. The 1% matches the k6 threshold; 10% is a judgement (with the cache warmed in `setup()`,
    almost no search should reach the limiter). The report gets a `429` column. Alternative: report the 429 share
    without failing on it; read the subdomain from `-e SUBDOMAIN` instead of pinning it.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### plan-reviewer, round 1 (2026-12-21): PLAN NEEDS CHANGES, all fixed

1. Tagged sub-metrics reach `data.metrics` only when a threshold names them: every key `readReport` reads now has a
   threshold (`max>=0`, `count>=0` where no target applies), and the tests use that key shape.
2. `save.js` data flow: `handleSummary` only gets `data`, so the report is now `saveReport(data)` from the counters
   `accepted`, `limited`, `other`, `server_errors` and the Trend `first_limited_at` (`null` when missing → "fail"),
   with a test for a summary without it.
3. Exact `/* global */` lines per file (`URL` in `lib.js`).
4. JSDoc `@param` / `@returns` types on every `lib.js` export (type-aware lint in the test).
5. `searchUrl(base, query)` with `encodeURIComponent`, tested.

Suggestions taken: the risk of a `failed` `https://example.com/` re-queued (Risks and the "before the run" command);
whitespace-tolerant text tests; slice 1 notes that the text tests stay red until slices 2 and 3.

### plan-reviewer, round 2 (2026-12-21): PLAN NEEDS CHANGES, fixed

1. The runner's `ALLOWED_PATHS_RE` does not include `load/`, so the ship commit would stop the run: added slice 0
   (manual prerequisite), a Commands for Ahmad row, a risk and Auto-decision 6 (OPEN, the plan stage ends BLOCKED).

Suggestions taken: `save.js` options as a `scenarios.save` block; setup requests untagged on purpose; the k6 version in
the report's Notes.

### plan-reviewer, round 3 (2026-12-21): PLAN OK

Suggestions taken (wording): slice 0 says both the plan stage and the build stage stop on the missing `load/`; the
commit-gate pattern change is recommended, not optional; `save.js` marks 200, 201 and 429 as expected statuses and its
pass rule rests on the counters.
