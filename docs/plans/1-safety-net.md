# Plan: [6b] Safety net: tests for milestones 1 to 6 and first deploy (#1)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/1-safety-net
Spec: PRD.md sections 6.1, 6.2 (queue consumer), 10, 11

## Goal

Milestones 1 to 6 get tests that run offline in `npm test -- --run`, without `.dev.vars` and without calling outside
services. The build stage checks or creates the remote D1 database and queue (Cloudflare MCP server), the first deploy
runs in CI after the merge, and the live URL goes into README.md.

## Docs brief

From the docs-researcher, December 2026.

**Testing (`@cloudflare/vitest-plugin` 1.x, Vitest 5)**

- The repo already uses the current config API: `cloudflareTest` from `@cloudflare/vitest-plugin` with `defineConfig`.
  `defineWorkersConfig` is gone. [config](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/)
- D1 migrations in tests: pass an async function to `cloudflareTest`. It reads the migrations with
  `readD1Migrations(dir)` and passes them as `miniflare.bindings.TEST_MIGRATIONS`. A setup file then calls
  `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)`. [config](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/),
  [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)
- `SELF` is deprecated. Call the handler directly instead: `worker.fetch(req, env, ctx)` with `createExecutionContext`
  and `waitOnExecutionContext`, or use `exports.default.fetch` from `cloudflare:workers`.
  [Vitest 3→4](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-from-vitest-3-to-vitest-4/),
  [first test](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/)
- `fetchMock` has been removed. Outbound calls are mocked by spying on `globalThis.fetch`, or with `@msw/cloudflare`.
  The Turnstile test keys still make a real siteverify call, so they cannot replace a mock.
  [mock outbound](https://developers.cloudflare.com/workers/testing/vitest-integration/mock-outbound-requests/),
  [Turnstile testing](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)
- The rate limiter is simulated locally. The reliable way to get a 429 is to pass an `env` whose `SAVE_LIMITER.limit`
  returns `{ success: false }`. [Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/)
- Queue consumer: `createMessageBatch(queue, messages)`, then `worker.queue(batch, env, ctx)`, then
  `getQueueResult(batch, ctx)`, which returns `explicitAcks` and `retryMessages`.
  [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)
- Workflows: `introspectWorkflow(env.PROCESS_LINK)` sees every instance that gets created, and `.get()` returns them.
  `mockStepResult({ name }, value)` stops a step from doing real work. Every introspector must be disposed
  (`await using`), or its state leaks into later tests. [test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)
- Storage is isolated per test file. Tests in the same file share D1, so each test uses its own URLs.
  [isolation](https://developers.cloudflare.com/workers/testing/vitest-integration/isolation-and-concurrency/)
- With `wrangler.configPath` set, tests load `.dev.vars` automatically. Setting `miniflare.bindings.TURNSTILE_SECRET`
  overrides it, so tests behave the same locally and in CI. [config](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/)
- The plugin turns on `nodejs_compat` in tests, but production does not have it. Do not import Node built-ins in `src/`.

**Remote setup and deploy**

- `wrangler deploy` creates the Workflow, and also creates a missing queue. The Rate Limiting binding has nothing to
  create: `namespace_id` is just an integer. [provisioning](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning),
  [rate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- D1 migrations are not applied by `deploy`. Run `d1 migrations apply my-stash --remote` first.
  [D1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/)
- Queues (since 2026-02), Workflows and D1 are on Workers Free, with daily limits. Not confirmed whether the Rate
  Limiting binding is on Free. [Queues changelog](https://developers.cloudflare.com/changelog/post/2026-02-04-queues-free-plan/),
  [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)
- The dead letter queue is left to 6c: `deploy` creates `stash-links-dlq` once it is configured.
  [DLQ](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)
- Turnstile: `wrangler turnstile widget create ... --domain <host>` prints the sitekey and the secret. With the real
  secret, the test sitekey's dummy token fails, so the page must use the real sitekey once it is deployed.
  [Spin](https://developers.cloudflare.com/turnstile/spin/), [testing](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)
- `wrangler secret put` deploys a new version, so run it after the Worker exists, or use `deploy --secrets-file`.
  [secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- No deploy blockers in `wrangler.jsonc`.

## Design

- **Bindings to add to `wrangler.jsonc`:** none. No new Cloudflare services.
- **Files to add or change:**
  - `vitest.config.mts`: an async `cloudflareTest` that passes `miniflare.bindings` of
    `TEST_MIGRATIONS` and `TURNSTILE_SECRET: 'test-secret'`, plus `setupFiles: ['./test/apply-migrations.ts']`.
  - `test/apply-migrations.ts`: applies the D1 migrations.
  - `test/env.d.ts`: declares `TEST_MIGRATIONS` on `Cloudflare.Env`, if `npm run check` needs it.
  - `test/helpers.ts`: builds a test `env` (fake queue, a limiter that always allows, and one that always refuses) and a siteverify fetch spy.
  - `test/setup.test.ts`, `test/url.test.ts`, `test/links.test.ts`, `test/queue.test.ts`, `test/process-link.test.ts`: the tests.
  - `src/url.ts`: `normaliseUrl` moves here out of `src/index.ts` and is exported, so it can be unit tested. Its
    behaviour does not change.
  - `src/index.ts`: imports `normaliseUrl`; adds doc comments to the functions that have none (rule 9).
    No behaviour change.
  - `README.md` and PROGRESS.md: the live URL, from the workers.dev subdomain (slice 5) or after the deploy (slice 6).
  - PROGRESS.md: the commands below go into the "Commands for Ahmad" table (done when the plan is approved).
  - `public/index.html`: unchanged. It keeps the test sitekey `1x00000000000000000000AA` until milestone 12.
- **Test approach:**
  - The handlers are called directly: `worker.fetch(req, testEnv, ctx)` and `worker.queue(batch, testEnv, ctx)`.
  - `testEnv` is `{ ...env, LINKS_QUEUE: { send: vi.fn() }, SAVE_LIMITER: { limit: vi.fn(async () => ({ success: true })) } }`,
    so the links tests never reach the real queue or the local rate limiter (no unexpected 429 after 20 saves).
    Without the fake queue, the local consumer would start `ProcessLink`, which fetches pages. The 429 tests swap in a
    limiter that returns `{ success: false }`.
  - Turnstile: `vi.spyOn(globalThis, 'fetch')` answers siteverify with `{ success: true | false }`. Each test checks
    that only siteverify was fetched. If the spy does not catch the handler's calls, the fallback is `@msw/cloudflare`
    (a new dev dependency, so I ask Ahmad first).
  - Queue tests check what happened, not which method was called: messages acked, none retried, one Workflow instance
    with id = `linkId`. So they still hold when 6c switches to `createBatch()`.
  - `introspectWorkflow` / `introspectWorkflowInstance` is started before `worker.queue` is called, because it only
    sees instances created after it starts. In the Workflow, `mockStepResult` replaces the `fetch title` step, or
    `mockStepError` makes it fail, so no page is fetched. The failure test also calls `disableRetryDelays()`, because
    the step retries 3 times with 5-second exponential backoff. Every introspector is disposed with `await using`.
  - In `process-link.test.ts`, each case first inserts its own `links` row (unique id and URL), then starts
    `introspectWorkflowInstance`, then calls `env.PROCESS_LINK.create`.
  - In the retry test, the fake `PROCESS_LINK` is cast to `Workflow`; `getQueueResult` is read after
    `await expect(worker.queue(...)).rejects`.
  - The 55 rows for the "newest 50" test have `created_at` in 2099, so rows from other tests in the same file cannot
    get into the top 50.
- **Request flow:** unchanged.
- **Decisions and the alternative considered** (these go to the decisions log):
  - **Test keys until milestone 12** (Ahmad's choice, 2026-12-18). The first deploy uses Turnstile's always-pass test
    sitekey and test secret, so on the live site the rate limit is the only guard. This matches PRD section 13.
    Alternatives: a `TURNSTILE_SITEKEY` var served by `GET /api/config` (real protection now, but extra scope and a
    new route), or a hard-coded real sitekey whose widget also lists localhost (the docs advise against that).
  - **Tests set `TURNSTILE_SECRET` in `miniflare.bindings`** and never depend on the local secrets file, so the result is the
    same locally and in Workers Builds CI. Alternative: the secrets file in CI. Rejected: it is a secret, and runs
    would differ.
  - **The links tests use a fake queue producer:** the request path is tested on its own, and the consumer gets its
    own tests. Alternative: the real local queue. Rejected: it starts Workflows that fetch pages.
  - **Siteverify is mocked with a `fetch` spy, not MSW:** no new dependencies. MSW stays as the fallback.
  - **`normaliseUrl` moves to its own module:** it can be unit tested without exporting internals from the entry point.
    The move is a pure refactor done in slice 1, before the tests, so the tests-first commit still passes
    `npm run check` (rule 7). The tests-first commit is allowed to have failing tests (CLAUDE.md flow, step 3), but not
    type errors.

## Tests (written first)

| Acceptance criterion                       | Test file and case                                                                                                                                                                                                                                                                            |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test setup                                 | `test/setup.test.ts`: `env.TURNSTILE_SECRET === 'test-secret'` (proves the local secrets file is overridden); the `links` table exists                                                                                                                                                        |
| URL normalising                            | `test/url.test.ts`: keeps `https` and `http`; removes `#fragment`; trims spaces; rejects `ftp:`, `javascript:` and `mailto:`; rejects non-strings and `''`; rejects `not a url`                                                                                                               |
| POST 201 new / 200 existing                | `test/links.test.ts`: the first save returns 201 with `{ link }` (`status: 'queued'`, normalised url) and calls `LINKS_QUEUE.send` once with `{ linkId, url }`; saving the same URL again, also with a different `#fragment`, returns 200, the same `id`, and no new `send` call              |
| POST 400 `bad_url`                         | `test/links.test.ts`: `ftp://x` and a missing url, each with a valid token, return 400 `{ error: 'bad_url' }`; nothing is written to D1 and nothing is sent                                                                                                                                   |
| POST 403 `bot_check_failed`                | `test/links.test.ts`: siteverify says `success: false` → 403; a missing token → 403 with no siteverify call; a body that is not JSON → 403, because the token is checked before the URL (this is the current behaviour); nothing is written to D1                                             |
| POST 429 `too_many_requests`               | `test/links.test.ts`: the limiter returns `success: false` → 429; it was called with `{ key: <cf-connecting-ip> }`; no siteverify call, nothing in D1                                                                                                                                         |
| GET newest first, at most 50               | `test/links.test.ts`: 55 rows seeded with 2099 timestamps → 50 returned, newest first                                                                                                                                                                                                         |
| Queue consumer starts a Workflow           | `test/queue.test.ts`: one message → acked, not retried; `introspectWorkflow` shows one instance with id = `linkId`, and it reaches `complete` (the `fetch title` step is mocked)                                                                                                              |
| Repeated delivery is harmless              | `test/queue.test.ts`: the same message delivered in two batches → both acked, none retried, still one instance                                                                                                                                                                                |
| A real failure is retried                  | `test/queue.test.ts`: `PROCESS_LINK.create` and `get` both throw (fake binding in `testEnv`) → `worker.queue` rejects (the runtime then retries the whole batch); `explicitAcks` is empty                                                                                                     |
| Workflow outcome (6.2)                     | `test/process-link.test.ts`: `fetch title` mocked to return `'T'` → the row is `done` with title `'T'`; `fetch title` mocked to fail (with `disableRetryDelays()`) → the row is `failed` with `error` set, and the instance ends `complete`, not `errored`, because `run()` catches the error |
| Outside calls mocked; check and tests pass | every test: the fetch spy allows only siteverify; `npm test -- --run` and `npm run check` pass                                                                                                                                                                                                |
| Remote resources, first deploy, README URL | not tested automatically: slice 5 (MCP) checks/creates D1 and the queue and adds the URL; CI deploys; slice 6 (manual)                                                                                                                                                                        |

## Slices

- [x] 1. Test setup and refactor: `vitest.config.mts` (migrations, test bindings), `test/apply-migrations.ts`;
      move `normaliseUrl` to `src/url.ts` (no behaviour change). `npm run check` passes.
- [x] 2. The test-writer writes `test/helpers.ts` and the tests from the table above. They are committed while some
      may still fail, but `npm run check` passes (no type errors).
- [x] 3. The setup, URL, links, queue and Workflow tests pass against the current code. No behaviour change is
      expected: if a test shows a real bug, fix it and record it in AI_NOTES.md.
- [x] 4. Doc comments on the functions in `src/` that have none (rule 9).
- [x] 5. Remote resources with the Cloudflare MCP server (rule 8, automated-run exception), one request per call.
      `${accountId}` is the MCP server's account. (a) D1: `GET /accounts/${accountId}/d1/database` (filter
      `name=my-stash`). If `my-stash` exists with id `596503a5-2c20-4867-a2e3-7afa6a5982ee`, reuse it; if it exists
      with another id, put that id in `wrangler.jsonc`; if it does not exist, `POST /accounts/${accountId}/d1/database`
      with `{ name: 'my-stash' }` and put the new id in `wrangler.jsonc`. After any change to `wrangler.jsonc`, run
      `npx wrangler types`. (b) Queue: `GET /accounts/${accountId}/queues`; if `stash-links` is missing,
      `POST /accounts/${accountId}/queues` with `{ queue_name: 'stash-links' }` (optional, `deploy` would create it,
      but this makes it visible). (c) Workflow: nothing to create; `deploy` creates `process-link`. Migrations: the CI
      `deploy` job. (d) Live URL: `GET /accounts/${accountId}/workers/subdomain`; if a subdomain is set, write
      `https://stash-edge.<subdomain>.workers.dev` into README.md, labelled "live after the first CI deploy", and into
      the 6b section of PROGRESS.md; if none is set, leave the URL to slice 6. (e) Record what was found or created
      (names, ids) in this plan and in PROGRESS.md "Commands for Ahmad", marked done.
- [ ] 6. (manual) Ahmad: set the CI/CD secrets and `DEPLOY_ENABLED` (PROGRESS.md), so the merge deploys; after the
      first deploy run `npx wrangler secret put TURNSTILE_SECRET` with the always-pass test secret; if slice 5 found no
      workers.dev subdomain, put the live URL in README.md and PROGRESS.md; then check by hand on the live site that a
      saved link reaches `done`.

**Slice 5 result (2026-12-20, Cloudflare MCP, GET only, nothing created or changed):** D1 `my-stash` exists with id
`596503a5-2c20-4867-a2e3-7afa6a5982ee` (matches `wrangler.jsonc`, so no change and no `wrangler types` needed); queue
`stash-links` exists (id `1de4d874398145edba1359ebf34139a1`); workers.dev subdomain `aqasim81`, so the live URL is
`https://stash-edge.aqasim81.workers.dev`, now in README.md and PROGRESS.md (live after the first CI deploy).

**Build notes:** all 30 tests passed against the current code, so no bug was found and AI_NOTES.md has no entry. The
`fetch` spy catches the handler's fetches, so MSW was not added (Auto-decision 4 not used). The test-writer added
`"lib": ["es2024", "esnext.disposable"]` to `test/tsconfig.json`, which `await using` needs. The tests call the
handlers through a typed alias in `test/helpers.ts`, because `src/index.ts` declares `fetch`/`queue` with two
parameters. Two "uncaught exception" log lines in the test output (`instance.already_exists`, `page unreachable`) are
the failures the tests cause on purpose.

The commands for Ahmad are copied to the "Commands for Ahmad" table in PROGRESS.md in the plan stage, when the plan is
approved (rule 8).

## Commands for Ahmad

Deploys run in CI (`.github/workflows/ci.yml`, job `deploy`, on every push to `main`); the CI/CD secrets in the
GitHub Environment `production` must be set first (see "Commands for Ahmad" in PROGRESS.md). The D1 database and the
queue are checked or created by the build stage through the Cloudflare MCP server (slice 5), not by Ahmad. These
steps are also copied to the "Commands for Ahmad" table in PROGRESS.md.

1. Set the CI/CD secrets and `gh variable set DEPLOY_ENABLED --body true` (PROGRESS.md), before this pull request is
   merged. The merge then runs the `deploy` job, which applies the migrations remotely and deploys; its log shows the
   `https://stash-edge.<subdomain>.workers.dev` URL. Do not test the site before step 2: Save returns 403 until then.
   `run_all.sh` merges without waiting: if `DEPLOY_ENABLED` is not set at that moment, the `deploy` job is skipped
   and the first deploy happens on the next push to `main` (the next merged issue).
2. After the first deploy: `npx wrangler secret put TURNSTILE_SECRET`, then paste the always-pass test secret
   `1x0000000000000000000000000000000AA`. Real keys come in milestone 12.
3. Open the live URL and save a link; it should reach `done`. If README.md has no live URL yet, add it there and in
   PROGRESS.md (6b section).

## Risks and open questions

- Until milestone 12 the live site is public, and Turnstile always passes. The rate limit (20 saves a minute per IP)
  and Workers Free daily limits cap abuse; there is no private data yet.
- Not confirmed whether the Rate Limiting binding works on Workers Free. If `deploy` rejects it, Ahmad decides between a
  paid plan and dropping the binding for now.
- Not confirmed that `vi.spyOn(globalThis, 'fetch')` catches the handler's fetches. MSW is the fallback.
- A Workflow started in a test may outlive it. Introspectors are disposed, and each test waits until the run is `complete`.
- If siteverify fails (network error, or an answer that is not JSON), Save gives an unhandled 500. Out of scope:
  propose a follow-up issue, together with checking `hostname` in `src/turnstile.ts`, which the docs advise.
- The CI `deploy` job applies the D1 migrations before it deploys, so no remote migration step is needed here.
- The working tree was already committed in 916ba49, so the PROGRESS.md item "commit everything in the working tree" is done.
- The open questions above are settled under Auto-decisions.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Remote D1 and queue via the Cloudflare MCP server (slice 5)**, not Ahmad's `wrangler d1 list` / `queues create`.
   Why: CLAUDE.md's automated-run exception to rule 8; GET first, reuse what exists, never delete. Alternative: leave
   them to `deploy` (creates the queue, not D1) or to Ahmad by hand, which stops the queue.
2. **Live URL from the workers.dev subdomain (GET) before the merge**, so the README criterion is met in this pull
   request. Why: the URL is fixed by Worker name and account subdomain. Alternative: Ahmad adds it after the deploy
   (still the fallback in slice 6 if no subdomain is set).
3. **Keep the Rate Limiting binding** although its Workers Free status is not confirmed. Why: it is the only guard
   until real Turnstile keys (milestone 12). Alternative: drop it now. If the CI deploy rejects it, that is a follow-up
   issue, not a change here.
4. **`@msw/cloudflare` may be added as a dev dependency without asking** if `vi.spyOn(globalThis, 'fetch')` does not
   catch the handler's fetches. Why: the plan already names it as the fallback; a dev dependency does not ship.
   Alternative: stop and ask. Recorded in AI_NOTES.md if it happens.
5. **Siteverify network errors (500) and the `hostname` check stay out of scope**; the pull request proposes a
   follow-up issue. Why: the issue asks for tests of the current behaviour. Alternative: fix them here.
6. **No `tsc -p test` in `npm run check`** (plan-reviewer suggestion). Why: a tooling change outside the issue; the
   typed ESLint rules already use `test/tsconfig.json`. Alternative: add it now for stricter test typing.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-18)

Verdict: **PLAN NEEDS CHANGES**

Must fix:

1. Wrong expectation: a body that is not JSON returns **403**, not 400, in the current `addLink` (the body is parsed, then Turnstile is checked before the URL, so `token` is undefined). Either expect 403, or treat it as a planned behaviour change. The plan says "no behaviour change".
2. The links tests use the real `LINKS_QUEUE`. In Miniflare the local consumer then runs, starts `ProcessLink`, and `fetchTitle` makes real fetches to the test URLs. That breaks "only siteverify is fetched" and lets state leak between tests. Pass an `env` with a fake `LINKS_QUEUE.send` (`vi.fn()`) and count the calls. Say this in the test approach.
3. Slice 1 renames the local secrets file, but the hook and the permissions block Claude from touching it. Make it a step for Ahmad, or prove the override in a test instead (for example, assert that `env.TURNSTILE_SECRET === 'test-secret'`).
4. Scope: `GET /api/config`, the `TURNSTILE_SITEKEY` var and explicit rendering are not in the issue or in PRD section 10. PRD section 13 puts "real Turnstile keys" in milestone 12. Ahmad must choose between this design and keeping the test keys until 12, and the choice goes in the decisions log. If it stays: ask Ahmad to add `/api/config` to the PRD API table. Add "put the `TURNSTILE_SITEKEY` test key in the local secrets file" to Ahmad's commands, because Claude cannot edit that file. Load the script with `api.js?render=explicit`, and handle a failed `/api/config` call.
5. Rule 8: the commands have to go into the "Commands for Ahmad" table in PROGRESS.md. Add this to a slice; the plan currently lists them only in this file.
6. Untested failure path in the consumer: when `create` throws and `get` also throws, the message must be retried (`retryMessages` holds it, it is not acked). Add this test.

Suggestions:

- GET 50: other tests in the same file insert rows with the current time. Seed the 55 rows with later timestamps, or check only the count and the order.
- Add a test for siteverify failing (network error or non-JSON). Today that gives an unhandled 500; note a follow-up if that is acceptable.
- Add a Workflow failure test: mock the `fetch title` step to throw, then expect the status `failed`. This is cheap, and 7 builds on it.
- 429 test: also assert that the limiter key is the `cf-connecting-ip` value.
- Slice 4: say that the `/api/config` test is expected to stay red until slice 5.
- A widget created with `--domain localhost` would let one real sitekey work locally too. This is an alternative to the config route that is worth showing Ahmad.

### Plan re-review (plan-reviewer, 2026-12-18)

Verdict: **PLAN NEEDS CHANGES**

Earlier items: 1 (non-JSON → 403), 2 (fake `LINKS_QUEUE`), 3 (override proven by a test, no file edit), 4 (config route dropped, decision logged) and 6 (retry test added) are resolved. 5 is resolved in Design, but no slice owns it (see suggestions).

Must fix:

1. "A real failure is retried" expects the wrong result. When `create` and `get` both throw, `queue()` in `src/index.ts` rethrows, so `worker.queue(...)` rejects and the whole batch is retried. `retryMessages` stays empty, because nothing calls `message.retry()` (Queues JS API docs, `getQueueResult` test API). The test should expect `worker.queue` to reject and `explicitAcks` to be empty. Otherwise slice 4 fails against code that should not change.
2. The Workflow failure test will time out. `fetch title` has `retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }`, so `mockStepError` without `times` waits about 35 s, which is over Vitest's 5 s default. Add `disableRetryDelays()` in the same `modify`. Also say that the instance ends `complete`, not `errored`, because `run()` catches the error and runs `mark failed`.

Suggestions:

- Slice order: slice 1 says the "test setup" cases pass, but they are in `links.test.ts`, which the test-writer only writes in slice 2. Move that check to slice 2, or put the setup cases in their own file in slice 1.
- Rule 8 / earlier item 5: name the slice or plan-stage step that copies the commands into PROGRESS.md, so it is not forgotten.
- The 201/200/400/403 tests use the real local `SAVE_LIMITER` (20 per minute). Give each test its own `cf-connecting-ip`, or use an always-allow fake, so a growing file never gets a 429 it did not expect.
- Introspectors: create `introspectWorkflow` before calling `worker.queue` (it only captures instances created after it starts).
- Committing `url.test.ts` before `src/url.ts` exists makes `npm run check` (tsc) fail at that commit, and rule 7 says check must pass before every commit. Say whether the test-first commit is an accepted exception.

### Plan review 3 (plan-reviewer, 2026-12-18)

Verdict: **PLAN OK**

Both must-fix items from review 2 are resolved. The retry test now expects `worker.queue` to reject with `explicitAcks` empty, which matches the rethrow in `queue()` in `src/index.ts`. The Workflow failure test uses `disableRetryDelays()` and expects the instance to end `complete`, which matches the `catch` in `ProcessLink.run`. The suggestions from review 2 are also done: setup cases are in `test/setup.test.ts`, there is an always-allow fake limiter, introspectors start first, `src/url.ts` moves in slice 1, and the PROGRESS.md copy happens at approval. All 7 acceptance criteria have a design element, a test and a slice. The scope matches the issue. No remote command is run by Claude.

Must fix: none.

Suggestions:

- `npm run check` runs `tsc --noEmit` with the root `tsconfig.json`, and that file excludes `test/`. Type errors in tests are caught only partly, through the typed ESLint rules (`projectService` uses `test/tsconfig.json`). Adding `tsc -p test` to `check` would be a tooling change, so ask Ahmad first. Without it, "no type errors" in slice 2 is a weaker guarantee than the plan says.
- `test/process-link.test.ts`: say that each case first inserts its own `links` row with a unique id and url, then calls `env.PROCESS_LINK.create`, with `introspectWorkflowInstance(env.PROCESS_LINK, id)` started before the create call. Without that row, the `done`/`failed` assertion has nothing to read.
- Retry test: the fake `PROCESS_LINK` needs a cast to `Workflow`. Read `getQueueResult(batch, ctx)` after `await expect(worker.queue(...)).rejects`, so the rejection does not cut the test short.
- Command 6 (`secret put`) creates a new version. Until it runs, the deployed Save returns 403. That is fine, but tell Ahmad not to test the site before step 6.

### Plan review 4 (plan-reviewer, 2026-12-20)

Verdict: **PLAN OK**

Checked the changes since review 3 (slice 5, manual slice 6, "Commands for Ahmad", Auto-decisions) against issue #1, CLAUDE.md, `.github/workflows/ci.yml` and the MCP guard. All 7 acceptance criteria still have a design element, a test or a slice: remote D1 and queue in slice 5 (the Workflow is created by `deploy`); migrations by the CI `deploy` job; Turnstile secret and first deploy in manual slice 6; README URL in slice 5 with slice 6 as fallback. Slice 5 uses only GET on account paths and POST on D1 databases and queues, GET first, no DELETE, no secrets. The Worker name and D1 id match `wrangler.jsonc`; `workers_dev` is not turned off. Claude runs no remote `wrangler` command. All Auto-decisions can be undone and stay inside the issue's scope.

Must fix: none.

Suggestions (wording; applied in the plan stage): make Goal, Design and the Tests table match slice 5; restore slice 5's steps after Prettier folded them; note that `run_all.sh` may merge before `DEPLOY_ENABLED` is set (deploy then happens on the next push to `main`); say where `accountId` comes from and that the queue POST is optional; label the README URL "live after the first CI deploy". `npx wrangler types` after a `database_id` change does not change types, but keep it for rule 5.
