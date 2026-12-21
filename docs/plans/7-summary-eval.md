# Plan: [16] Summary evaluation: npm run eval and report (#7)

Status: approved (auto: plan-reviewer PLAN OK) <!-- draft → reviewed → approved (only Ahmad sets approved; an automated run sets `approved (auto: plan-reviewer PLAN OK)`) -->
Branch: feat/7-summary-eval
Spec: PRD.md section 6.8 (and 12, "AI summaries can be wrong or empty")

## Goal

`npm run eval` reads the sample URLs in `docs/CHECKLIST.md`, sends each page through the real summary step
(`summarise`: main model, then the fallback model, through AI Gateway) and checks each summary: not empty, at most
three sentences, shares a keyword with the page title. It writes `docs/eval-report.md` with the pass rate per check
and for all checks together, against the 90% target. The README links the report. The real run is Ahmad's (it
spends account neurons); this issue ships the tool, its offline tests and a "Not run yet" report.

## Docs brief

From the docs-researcher (2026-12-21). Facts already in `docs/plans/5-ai-summary.md` (models, gateway settings,
neurons) are not repeated.

- `getPlatformProxy<Env>({ configPath, environment, persist, remoteBindings })` (wrangler Node API, `remoteBindings`
  defaults to `true`) returns `{ env, cf, ctx, caches, dispose }`. It runs in Node, does not run the Worker's code,
  gives vars as plain values on `env`, and supports the Workers AI binding (remote; "will incur usage charges even in
  local development"). Call `dispose()` at the end. The proxies are a "best-effort emulation".
  [wrangler API](https://developers.cloudflare.com/workers/wrangler/api/)
- Remote bindings need an authenticated Wrangler (`npx wrangler login` or `CLOUDFLARE_API_TOKEN`).
  [local development](https://developers.cloudflare.com/workers/local-development/)
- **Not confirmed by the docs:** that `env.AI.run(..., { gateway })` and `env.AI.toMarkdown({ name, blob })` work
  through the proxy (Blob argument). Ahmad's first run finds out; the documented fallback for the conversion is the
  REST API `POST /accounts/{id}/ai/tomarkdown`.
  [REST](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/usage/rest-api/)
- The proxy reads every binding of the config it is given. `wrangler.jsonc` has a Durable Object without
  `script_name` and a Vectorize index with `remote: true`, whose proxy behaviour is not documented; hence a minimal
  config for the eval (Design).
- `@cloudflare/vitest-plugin` (Workers pool): `node:fs` there is a virtual file system, so a test inside workerd cannot
  write `docs/eval-report.md` on the host. [fs](https://developers.cloudflare.com/workers/runtime-apis/nodejs/fs/)
- `toMarkdown` is free for HTML (only image conversion uses paid models).
  [Markdown Conversion](https://developers.cloudflare.com/workers-ai/features/markdown-conversion/)
- Cost: 12 pages ≈ 14 neurons input + at most ≈ 28 output each on gemma, about 500 neurons at worst (5% of the
  10,000 free a day); 12 to 24 calls stay under the gateway's 30 a minute.
  [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)
- AI Gateway caches identical requests (key: provider, endpoint, model, auth header, full body; `cache_ttl` 1 day on
  both gateways), so a re-run within a day can be answered from the cache. Whether `metadata` is part of the key is
  not documented. [caching](https://developers.cloudflare.com/ai-gateway/features/caching/)
- Binding calls to a gateway with authentication on are pre-authenticated; no `cf-aig-authorization` header.
  [authentication](https://developers.cloudflare.com/ai-gateway/configuration/authentication/)
- `src/summary.ts`, `src/fetch-page.ts` and `src/browser-run.ts` import only `NonRetryableError` from the workerd
  module `cloudflare:workflows`, which Node cannot load: the eval's Vitest config aliases it to a small Node stub.
- Node's `fetch` (undici) with `redirect: 'manual'` returns the real 3xx response and its `Location` header (unlike
  browsers), so `fetchPage` works unchanged in Node. Do not change it for the eval.

## Design

### How `npm run eval` runs

`npm run eval` = `vitest run --config eval/vitest.config.mts`: a second Vitest config in the **Node** pool (not the
Workers pool, which cannot write host files). Vitest is only the TypeScript runner here: it compiles `src/` as it is,
resolves extensionless imports and aliases `cloudflare:workflows`. The default `vitest.config.mts` and CI never pick
the eval up (its file is `eval/summary.eval.ts`, not `*.test.ts`, and the default include does not match it).

1. `getPlatformProxy({ configPath: 'eval/wrangler.jsonc' })` gives `env.AI` (remote Workers AI) and
   `env.AI_GATEWAY` (`stash-staging`). `assertGateway(env.AI_GATEWAY)` stops the run at once with `no_ai_gateway`
   when it is empty, instead of reporting 0% for every sample.
2. `parseSampleUrls(checklist)` reads the URL and title lines under `# Sample URLs` in `docs/CHECKLIST.md`.
3. `evaluateSamples(samples, deps)`, one sample at a time (no burst against the 30-a-minute gateway limit):
   - read the page with `readSamplePage(ai, url)`: `fetchPage(url)` (the app's fetch: SSRF check per hop, 512 KB
     cap), then `ai.toMarkdown()`, then `pageText(markdown, extractTitle(html))` (title + 8000-character excerpt).
     This is `convertPage` of `src/page-fallback.ts` without R2 (the eval keeps nothing), with the same error text
     `to_markdown_failed: <error>`; its doc comment says so. A page that cannot be read is listed as `unreadable` with
     its reason and left out of the rates (it tests the page step, not the summary step).
   - summarise like the Workflow: `summarise(ai, SUMMARY_MODEL, gateway, 'eval-<n>', page)`; when it throws or
     returns `null`, `summarise(ai, FALLBACK_MODEL, ...)`. The result records the summary (or `null`), the model
     that answered and the error text if both failed.
   - check it: `checkSummary(summary, title)` with the page title (or the checklist title when the page has none).
4. `evalReport(results, { date, gateway })` builds the Markdown; the runner formats it with Prettier's `format`
   (parser `markdown`, the repo's `.prettierrc` through `resolveConfig`), writes `docs/eval-report.md` with `node:fs`,
   calls `dispose()`, then fails (exit code 1) when the all-checks pass rate is under 90%, so a below-target run is
   visible in the terminal. The report is written either way, and `prettier --check .` in `npm run check` stays green.

### The checks (`src/eval.ts`, pure, no bindings)

- **Not empty:** the summary is a string with non-space text.
- **At most three sentences:** its own count, with the sentence end of `cleanSummary`: split the trimmed text after
  `.`, `!` or `?` followed by whitespace (`…` dropped in the code review, see Auto-decision 13); count the non-empty parts (text without end punctuation counts as one). `3.5`
  and `e.g.foo` do not split. Empty text counts 0 and fails "not empty" only.
- **Shares a keyword with the title:** keywords are the title's words (lower-case, split on anything that is not a
  Unicode letter or digit), at least 3 characters, minus a short stop list of English filler and title boilerplate
  (`the`, `and`, `for`, `with`, `docs`, `documentation`, `overview`, `home`, `page`, `github`, `wikipedia`, ...). A
  summary word matches a keyword when equal after dropping one trailing `s` from both. A title with no keyword left
  fails the check (shown as "no keyword in title").
- A sample passes when all three pass. Rates = passes / evaluated samples (unreadable excluded), as whole percent;
  zero evaluated samples gives 0% and "below the target".

### Report (`docs/eval-report.md`)

- Heading, run date (UTC), gateway, main and fallback model, how many samples were evaluated and how many unreadable.
- Table of rates: not empty, at most three sentences, shares a title keyword, all checks; the line
  `Target: 90% of summaries pass all checks` and `Result: meets the target` or `Result: below the target`.
- Per sample: URL, title, model that answered, sentence count, matched keyword (or `none`), pass/fail, and the
  summary text. Page-derived text is escaped for a Markdown table by `escapeCell` (a backslash before each backslash,
  pipe character, `[` and `]`, `<` as `&lt;`, `>` as `&gt;`, newlines as spaces), so a page cannot inject markup, a
  link or an image into the committed doc (`[` and `]` added in the ship review).
- Unreadable pages with their reason.
- A note that AI Gateway caches identical requests for a day, so a re-run within a day may show cached answers, and
  how to run it (`npx wrangler login`, `npm run eval`).

### Files

- `src/eval.ts` (new, small functions, each with a short doc comment): `parseSampleUrls(markdown)`,
  `titleKeywords(title)`, `sentenceCount(text)`, `checkSummary(summary, title)`, `escapeCell(text)`,
  `assertGateway(id)`, `readSamplePage(ai, url)`, `evaluateSamples(samples, deps)` (deps: `readPage(url)`,
  `summarise(model, linkId, page)`; tests pass fakes), `passRates(results)`, `evalReport(results, meta)`,
  `TARGET_PASS_RATE = 0.9`.
- `eval/vitest.config.mts` (new): `root` = project folder, `test.include: ['eval/*.eval.ts']`, Node environment,
  `testTimeout` 10 minutes, `resolve.alias` `cloudflare:workflows` → `eval/workflows-stub.ts`.
- `eval/workflows-stub.ts` (new): `export class NonRetryableError extends Error` (name set), the only export the
  imported modules use.
- `eval/wrangler.jsonc` (new): `name: stash-edge-eval`, the top-level `compatibility_date` and flags of
  `wrangler.jsonc`, only `"ai": { "binding": "AI" }` and `vars.AI_GATEWAY: "stash-staging"`. No `main` (the Worker
  code never runs).
- `eval/summary.eval.ts` (new): the runner above (one `test`), wiring `getPlatformProxy`, `assertGateway`,
  `readSamplePage`, `summarise`, Prettier `format` and `node:fs`.
- `eval/tsconfig.json` (new): extends the root config; `types` written like the root's
  (`["../worker-configuration.d.ts", "node"]`); includes `./*.ts`, `./*.mts` and `../worker-configuration.d.ts`.
  `npm run check` gains `tsc -p eval/tsconfig.json`. Check that ESLint's `projectService` finds this tsconfig for
  `eval/*.ts` (else add it to the ESLint config's allowed default project).
- `package.json`: script `"eval": "vitest run --config eval/vitest.config.mts"`; `check` as above.
- `docs/eval-report.md` (new): the "Not run yet" placeholder (slice 5); Ahmad's run overwrites it.
- `README.md`: a link to `docs/eval-report.md` in the `npm run eval` row of the commands table and a short line
  "Summary quality" (link to the report; "not run yet" until Ahmad's run).
- `PROGRESS.md`: milestone 16 status, section "16. Summary evaluation", decisions log lines (including the cost of
  the remote proxy: neurons and a temporary remote session per run), Commands for Ahmad rows.

No new binding, no change to `wrangler.jsonc`, no new remote resource, no change to the summary step itself.

### Decisions and the alternative considered (these go to the decisions log)

- **The eval runs in Node through Vitest with `getPlatformProxy`:** the real `env.AI` binding and the app's own
  `summarise` code, and the report can be written to disk. Cost per run: a temporary remote session for the `AI`
  binding and about 500 neurons at most. Alternatives: a Workers-pool Vitest run with remote bindings (cannot write
  host files; passing results to a Node reporter is not documented for the plugin); a plain Node script (needs a
  loader for `cloudflare:workflows` and extensionless imports); a dev-only route in the Worker (public surface).
- **A minimal `eval/wrangler.jsonc` (only `AI` and `AI_GATEWAY`):** the proxy would otherwise start every binding of
  `wrangler.jsonc` (a Durable Object without `script_name`, a remote Vectorize index). Alternative: the main config.
- **Gateway `stash-staging`:** eval calls do not fill production logs or use production's rate limit; models and code
  are the same as production. Alternative: `stash` (the production gateway, as local `npm run dev` uses).
- **Pages are read with fetch + `toMarkdown()` (the Workflow's fallback path), not Browser Run:** free, no Browser Run
  minutes or 10-second pacing on Workers Free; the summary step is what is evaluated. Alternative: Browser Run
  `markdown` (closer to the main path, slow and capped on Free).
- **Main model, then the fallback on an error or empty answer, as in the Workflow:** the report shows what a user
  would get, and which model answered. Alternative: main model only.
- **Checks on the summary the step returns (after `cleanSummary`), with an independent sentence count:** that is what
  the list shows. Alternative: check the raw model answer (would need a second code path next to `summarise`).
- **Unreadable pages are listed but left out of the rates:** the target is about summaries. Alternative: count them as
  failures.
- **The report is formatted with Prettier before it is written:** it is committed and `npm run check` runs
  `prettier --check .`. Alternative: list it in `.prettierignore`.

## Tests (written first)

All offline in the Workers pool (`test/`), no Workers AI call: `ai`, `fetch` and the summarise/readPage dependencies
are fakes. The runner `eval/summary.eval.ts` only wires real services; Ahmad's real run (slice 6) exercises it.

| Acceptance criterion                                                              | Test file and cases |
| --------------------------------------------------------------------------------- | ------------------- |
| `npm run eval` runs the sample URLs in docs/CHECKLIST.md through the summary step | T1, T2, T3 below    |
| Checks per summary: not empty, at most three sentences, title keyword             | T4 below            |
| Writes `docs/eval-report.md` with pass rates; target 90% or more                  | T5, T6 below        |
| README links the report                                                           | T7 below            |

- **T1** `test/eval.test.ts`, `parseSampleUrls`: on the real `docs/CHECKLIST.md` (`?raw`) it gives 12 samples, the
  first `https://developers.cloudflare.com/workers/` with title `Overview · Cloudflare Workers docs`; lines outside
  `# Sample URLs` and lines that are not http(s) are ignored.
- **T2** `test/eval.test.ts`, `evaluateSamples` with fakes: calls `summarise` with `SUMMARY_MODEL` and linkId
  `eval-1`, `eval-2`, ... in order, one at a time (the second starts after the first resolves); on a thrown error or
  `null` it calls `FALLBACK_MODEL` and records that model; both failing gives `summary: null` and the error text; a
  `readPage` that throws gives `unreadable` with the reason and no summarise call. `assertGateway('')` throws
  `no_ai_gateway`; `assertGateway('stash-staging')` does not.
- **T3** `test/eval.test.ts`, `readSamplePage` with a `fetch` spy and a fake `ai.toMarkdown`: returns the `<title>`
  and the Markdown excerpt (at most 8000 characters); a `toMarkdown` result with `format: 'error'` throws
  `to_markdown_failed: ...`; a blocked URL (`http://127.0.0.1/`) throws `blocked_address` without a fetch.
- **T4** `test/eval.test.ts`, `checkSummary`, `sentenceCount`, `titleKeywords`: `null` and whitespace fail all three
  checks; three sentences pass, four fail; `3.5` and a trailing `…` do not add a sentence; a sentence without end
  punctuation counts one; `titleKeywords('Overview · Cloudflare Workers docs')` gives `cloudflare` and `workers`
  (boilerplate dropped); the match is case-insensitive and `worker` matches `Workers`; a title of stop words only
  fails with "no keyword in title"; `Example Domain` matches the summary "This domain is for use in examples.".
- **T5** `test/eval.test.ts`, `passRates` and `evalReport`: rates per check and for all checks over evaluated samples
  only (unreadable left out); 9 of 10 passing gives 90% and "meets the target", 8 of 10 "below the target"; zero
  evaluated gives 0% and below. The report holds each rate as a whole percent, the line starting `Target: 90%`, one
  row per sample with its model, each unreadable page with its reason, and the cache note. `escapeCell`: a summary
  holding a pipe character, the markup `<img src=x onerror=alert(1)>` and a newline comes out with a backslash before
  the pipe, `&lt;img` and no newline, never as raw markup.
- **T6** `test/eval-config.test.ts` (static checks with `?raw` and the `test/jsonc.ts` parser): `package.json` has
  `"eval": "vitest run --config eval/vitest.config.mts"` and `check` includes `tsc -p eval/tsconfig.json`;
  `eval/wrangler.jsonc` has only the `ai` binding (no other binding keys) and `AI_GATEWAY` equal to
  `env.staging.vars.AI_GATEWAY` of `wrangler.jsonc`; `eval/vitest.config.mts` aliases `cloudflare:workflows` and
  includes only `eval/*.eval.ts`; the default `vitest.config.mts` does not mention `eval/`; `eval/summary.eval.ts`
  calls Prettier's `format` with parser `markdown` and `dispose()`; `docs/eval-report.md` exists and has a line
  starting `Target: 90%`.
- **T7** `test/delivery-readme.test.ts`: README contains a Markdown link to `docs/eval-report.md`.

## Slices

- [x] 1. `src/eval.ts` checks and parsing: `parseSampleUrls`, `titleKeywords`, `sentenceCount`, `checkSummary`,
      `escapeCell`, `assertGateway`; T1, T4 and the `escapeCell` and `assertGateway` cases green.
- [x] 2. `src/eval.ts` orchestration and report: `readSamplePage`, `evaluateSamples`, `passRates`, `evalReport`,
      `TARGET_PASS_RATE`; `test/eval.test.ts` green.
- [x] 3. Runner: `eval/vitest.config.mts`, `eval/workflows-stub.ts`, `eval/wrangler.jsonc`, `eval/summary.eval.ts`
      (with Prettier formatting), `eval/tsconfig.json`; `package.json` scripts `eval` and `check`;
      `test/eval-config.test.ts` green except the report-file case; `npm run check` green (Prettier, ESLint and tsc
      cover `eval/`). Claude does not run `npm run eval`.
- [x] 4. README link and "Summary quality" line, PROGRESS.md (milestone 16 status, section "16. Summary evaluation",
      decisions log, Commands for Ahmad); T7 green.
- [x] 5. Placeholder `docs/eval-report.md`, written by hand (Claude never runs `npm run eval`: it opens a remote proxy
      session and spends account neurons): heading, "Not run yet", the target line (exactly as below), the three
      checks, and how to run it (`npx wrangler login`, `npm run eval`). Prettier-clean. T6 all green; `npm run check`
      and `npm test -- --run` green. Target line:
      `Target: 90% of summaries pass all checks`
- [ ] 6. (manual) `npx wrangler login`, then `npm run eval` (about 500 neurons at most; calls Workers AI through
      `stash-staging`; no resource is created or changed). It overwrites `docs/eval-report.md`; commit it on a
      branch, open a pull request, and put the pass rate in README "Summary quality". If the run is below 90%, open an
      issue for tuning (prompt or token budget). If every page is `unreadable` with the same `to_markdown_failed`
      error, the proxy does not pass the Blob: open an issue to use the REST `tomarkdown` API instead.

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Done |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 16 (#7)   | No remote resource to create (the eval uses the existing `AI` binding and AI Gateway `stash-staging`)                                                                                                                                                                                                                                                                                                                                                                                                                          |      |
| 16 (#7)   | After the merge: `npx wrangler login`, then `npm run eval`; it writes `docs/eval-report.md` (about 500 neurons at most, a temporary remote session; AI Gateway → `stash-staging` → Logs shows the calls with metadata `linkId` `eval-<n>`). Commit the report on a branch, open a pull request, put the pass rate in README "Summary quality". Below 90%: open a tuning issue. Every page `unreadable` with `to_markdown_failed`: open an issue to use the REST `tomarkdown` API. A re-run within a day may get cached answers |      |

## Risks and open questions

- **Proxy behaviour not documented** for `toMarkdown` with a Blob and the `gateway` option: Ahmad's first run
  (slice 6) finds out; the fallback is the REST conversion API in a new issue.
- **The real run is Ahmad's:** until then the committed report is a "Not run yet" placeholder and the pass rate is
  unknown; the code paths are covered offline with fakes.
- **Remote proxy cost:** each run opens a temporary remote session for the `AI` binding (Wrangler login needed) and
  spends neurons (about 500 at most, 5% of the free daily 10,000).
- **Gateway cache:** a re-run within a day may return cached answers, so it does not re-measure the model. The
  report says so; changing the prompt or model changes the request and misses the cache.
- **Sample pages change** (Hacker News, the blog front page); the rates move between runs. Accepted: the report is a
  snapshot with its date.
- **The title is in the prompt,** so the keyword check is easy to pass; it still catches empty, off-topic or
  reasoning-only answers. PRD 6.8 defines the checks; a stronger check is out of scope.
- **Sentence counting is heuristic** (abbreviations like `e.g. ` split); the count is independent of `cleanSummary`,
  so a cut that leaves four sentences is caught.
- **Guardrails** on `stash-staging` (when Ahmad turns them on) may block a page (2016/2017): it shows as a failed
  summary with the error in the report.
- **Below 90%:** reported honestly; tuning is a follow-up, not part of this issue.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Runner: Vitest in the Node pool with `getPlatformProxy` and a minimal `eval/wrangler.jsonc`.** Why: it calls the
   app's real `summarise` with the real `AI` binding and can write the report; the Workers pool cannot write host
   files. Alternative: a plain Node script with a module loader, or a Workers-pool run.
2. **Gateway `stash-staging` for the eval.** Why: no eval traffic in production logs or its rate limit. Alternative:
   `stash`.
3. **Pages read with fetch + `toMarkdown()`, not Browser Run.** Why: free and fast on Workers Free; the summary step
   is under test. Alternative: Browser Run `markdown`.
4. **Unreadable pages are excluded from the rates and listed.** Why: the target measures summaries. Alternative:
   count them as failures.
5. **The real run is a manual slice for Ahmad; the build commits a "Not run yet" placeholder report** (from the plan
   review). Why: `npm run eval` opens a remote proxy session and spends account neurons, which an unattended session
   must not do (rule 8). The acceptance criterion "writes `docs/eval-report.md` with pass rates" is met by the code
   and its tests; the numbers come with Ahmad's run, so the pull request does not tick the 90% target as measured.
   Alternative: let the build run it once.
6. **A run below 90% is reported, not tuned in this issue.** Why: tuning the prompt or model changes the summary
   step, which is outside this issue's scope. Alternative: tune until the target is met.
7. **Title keywords drop a short stop list including title boilerplate (`docs`, `overview`, `github`, ...).** Why:
   matching on "docs" would make the check meaningless. Alternative: every word of 3+ characters.
8. **The report is Prettier-formatted by the runner** (from the plan review). Why: it is committed and checked by
   `prettier --check .`. Alternative: `.prettierignore`.
9. **Build: T6 reads the new files with plain `?raw` imports, not an eager `import.meta.glob`** (build session 1).
   Why: Vitest's fs module cache (on by default) kept the glob's empty result from the failing run after the files
   were written, so the tests kept failing until `npx vitest --clearCache`. `test/glob.d.ts` was removed with it.
   Alternative: keep the glob and clear the cache by hand.
10. **Build: one T2 assertion rewritten** from `toEqual({ reason: expect.stringContaining(...) })` to `toMatchObject`
    plus a key list and `toContain` (same meaning). Why: ESLint `no-unsafe-assignment` on the `any` matcher inside an
    object literal. Alternative: an eslint-disable comment.
11. **Build: the eval runner uses project-relative path strings** (`docs/CHECKLIST.md`, `docs/eval-report.md`; the
    Vitest root is the project folder) instead of `new URL(..., import.meta.url)`. Why: the Workers and Node `URL`
    types clash under `eval/tsconfig.json`. Alternative: casts.
12. **Build: the report's `Result:` line and rates use `passRates`; `meetsTarget` is false with zero evaluated samples,
    and compares with a 1e-9 tolerance** so 27 of 30 is not lost to floating point. Alternative: integer arithmetic.
13. **Code review: `sentenceCount` no longer splits after `…`** (the rule of `firstSentences` in `src/summary.ts`).
    Why: a kept summary like "Workers… run code. It scales. It is cheap." counted 4 and failed, though the app shows
    it. Consequence: on the cleaned summary the check now always passes; checking the raw model answer is a
    follow-up that needs a product decision. Alternative: keep `…` as an end (false failures).

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

PLAN NEEDS CHANGES

Must fix:

1. Slice 5 has Claude run `npm run eval`. That call starts a remote proxy session for the `AI` binding (the
   remote-bindings mechanism, like a remote dev session, which the hooks block) and spends account neurons. Claude
   must not run remote commands. Make the real run a `(manual)` slice for Ahmad only; the build writes the placeholder
   `docs/eval-report.md` ("Not run yet", `Target: 90%`, the commands). Drop Auto-decision 5 and the "if it runs"
   branch, and update Risks and Commands for Ahmad to match. **Done:** slices 5 and 6, Auto-decision 5, Risks,
   Commands for Ahmad.
2. `npm run check` runs `prettier --check .`, and `.prettierignore` does not list `docs/`. A generated Markdown table
   will almost never match Prettier's column alignment. Either the runner formats the report with Prettier's API, or
   `docs/eval-report.md` goes into `.prettierignore`. Choose one, add it to Files and slice 3, and add a test.
   **Done:** Prettier `format` in the runner (Design step 4, Files, slice 3, T6, Auto-decision 8).
3. Row 3 of the tests table is broken by a literal pipe. **Done:** the table now points to T1 to T7, written without a
   raw pipe.

Suggestions (all taken):

- `readSamplePage`: reason in its doc comment, same error text `to_markdown_failed: ...`. Done: Design step 3, T3.
- Stop early on an empty `AI_GATEWAY`, with a test. Done: `assertGateway`, Design step 1, T2.
- Note Node's `redirect: 'manual'` behaviour in the Docs brief. Done.
- `eval/tsconfig.json` `types` like the root; check ESLint's `projectService`. Done: Files.
- Name the remote proxy cost in the decisions log. Done: Files (PROGRESS.md), Decisions.

### Plan re-review (plan-reviewer, 2026-12-21)

PLAN OK

Must-fix items from the first review, checked:

1. Resolved: the real `npm run eval` is slice 6 `(manual)`; slice 5 writes the placeholder by hand; Auto-decision 5,
   Risks and Commands for Ahmad agree. No remote command is run by Claude.
2. Resolved: the runner formats the report with Prettier `format` (Design step 4, Files, slice 3, T6, Auto-decision 8).
3. Resolved: the tests table points to T1 to T7, no raw pipe.

Acceptance criteria: all four have design, test and slice (runs samples: Design 1-3, T1-T3, slices 1-3; checks:
Design "The checks", T4, slice 1; report and 90% target: Design 4 and Report, T5-T6, slices 2, 3, 5 (measured rate
only after manual slice 6, stated openly); README link: Files, T7, slice 4). Nothing outside PRD 6.8; no binding or
`wrangler.jsonc` change; tests offline with fakes, failure paths (fallback, both fail, unreadable, blocked URL, empty
gateway, zero evaluated) covered.

Suggestions:

- Slice 5: keep the target line on one line so the builder copies it exactly. Done.
- T1: reuse the existing `?raw` import pattern of the docs tests for `docs/CHECKLIST.md`.
- `src/eval.ts` is in the Worker's tsc/ESLint scope: keep it free of Node-only imports (`node:fs` and Prettier stay in
  `eval/summary.eval.ts`, as planned).
