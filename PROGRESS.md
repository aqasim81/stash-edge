# Stash: progress

The spec is `PRD.md`. Work items and their status live in GitHub Issues (texts also in `.github/issues/`),
grouped into the phase milestones below. This file holds the plan, the decisions log, the demo script and
the commands Ahmad runs himself.

**GitHub setup (once):** create the repo, push `main`, then run `scripts/github-setup.sh`.

**Per issue:** `/plan-issue <n>`, then `/build-issue <n>`, then `/ship-issue <n>`, each in a new session (see CLAUDE.md).

## Goal

A deployed portfolio project that shows Cloudflare's Developer Platform end to end: as many services as possible,
each with a real job, following Cloudflare's reference architectures and best practices, and easy to explain.

## Milestones

| #     | Milestone                                                           | Status                         | Phase                |
| ----- | ------------------------------------------------------------------- | ------------------------------ | -------------------- |
| 1-6   | Setup, Worker, D1, Turnstile, Rate Limiting, Queues, Workflows      | done                           |                      |
| 6b    | Safety net: tests for 1 to 6, first commit, first deploy            | done                           | 1 Foundation         |
| 6c    | Platform fixes: createBatch, DLQ, Logs + Traces + Issues, JSON logs | done                           | 1 Foundation         |
| 13    | Delivery: previews (Workers Previews), staging + production         | built; Ahmad's steps open (#3) | 1 Foundation         |
| 7     | Browser Run + R2                                                    | to do                          | 2 Content + AI       |
| 8     | Workers AI + AI Gateway                                             | to do                          | 2 Content + AI       |
| 9     | Vectorize + KV                                                      | to do                          | 3 Search + quality   |
| 16    | Summary evaluation (`npm run eval`)                                 | to do                          | 3 Search + quality   |
| 10+14 | StashAgent per owner: live feed, chat with RAG + Guardrails         | to do                          | 4 Agent + operations |
| 14b   | Remote MCP server `/mcp`                                            | to do                          | 4 Agent + operations |
| 15    | Analytics Engine metrics + `/api/stats`                             | to do                          | 4 Agent + operations |
| 12    | Deploy + Access                                                     | to do                          | 4 Agent + operations |
| 17    | WAF rules on a custom hostname                                      | to do                          | 5 Edge hardening     |
| 18    | Load testing with k6                                                | to do                          | 5 Edge hardening     |
| 11    | Cron Triggers + Email                                               | optional                       | later                |

After each phase: deploy, update the README and the demo script, and check that the walkthrough still takes about 3 minutes.

**Build 10 and 14 together:** make the live feed a StashAgent from the start instead of a plain Durable Object, then add chat to it.

**If time runs short, cut in this order:** 11, 18, 17, Access in 12, 14b, the chat part of 14, 15. Keep 6b, 13, 7, 8, 9 and 16:
they carry the delivery, AI, search and quality story.

**Before 17 (open question, decide during development):** which domain on Cloudflare to use for a hostname like
`stash.<domain>`. When milestone 17 is NEXT, ask me before planning it. If there is still no domain, write
`docs/waf-rules.md` and skip applying the rules.

## Commands for Ahmad

Remote commands Claude must not run. Claude adds them here; I run them.

| Milestone | Command                                                                                                                                                                                                                                                                                                                       | Done                                                                                                                                                                                                                                                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI/CD     | Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom token: Account › Workers Scripts › Edit, Account › D1 › Edit, Account › Queues › Edit, limited to your account. Store it only as a secret of the Environment `production` (below), never as a repository secret                                        |                                                                                                                                                                                                                                                                                                                                               |
| CI/CD     | `gh secret set CLOUDFLARE_API_TOKEN --env production` (paste the token)                                                                                                                                                                                                                                                       |                                                                                                                                                                                                                                                                                                                                               |
| CI/CD     | `gh secret set CLOUDFLARE_ACCOUNT_ID --env production` (the account id from `npx wrangler whoami`)                                                                                                                                                                                                                            |                                                                                                                                                                                                                                                                                                                                               |
| Queue     | Sign in the Cloudflare MCP server again with the products the issues need: in an interactive `claude` session run `/mcp`, choose the Cloudflare plugin, re-authenticate, and allow (read and edit) Workers, D1, Queues, R2, KV, Vectorize, AI Gateway and Workers AI                                                          |                                                                                                                                                                                                                                                                                                                                               |
| Queue     | Then `caffeinate -i scripts/auto/run_all.sh` (Claude turns on repository auto-merge after the queue's pull request is merged)                                                                                                                                                                                                 |                                                                                                                                                                                                                                                                                                                                               |
| CI/CD     | After 6b's remote resources exist (6b's commands): `gh variable set DEPLOY_ENABLED --body true`; from then on every push to `main` deploys. Until then the `deploy` job is skipped                                                                                                                                            |                                                                                                                                                                                                                                                                                                                                               |
| 6b        | Remote D1 `my-stash` and queue `stash-links`: checked or created by the 6b build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here)                                                                                                                                                  | done (2026-12-20, MCP GET: both already existed, nothing created; D1 `my-stash` id `596503a5-2c20-4867-a2e3-7afa6a5982ee` matches `wrangler.jsonc`; queue `stash-links` id `1de4d874398145edba1359ebf34139a1`; workers.dev subdomain `aqasim81`)                                                                                              |
| 6b        | Before 6b's pull request merges: the CI/CD secrets above and `gh variable set DEPLOY_ENABLED --body true`, so the merge runs the `deploy` job (migrations, then deploy). If it is set later, the first deploy happens on the next push to `main`                                                                              |                                                                                                                                                                                                                                                                                                                                               |
| 6b        | After the first deploy: `npx wrangler secret put TURNSTILE_SECRET`, paste the always-pass test secret `1x0000000000000000000000000000000AA` (real keys in milestone 12). Save returns 403 until this is done                                                                                                                  |                                                                                                                                                                                                                                                                                                                                               |
| 6b        | Open the live URL, save a link and check it reaches `done`. If README.md has no live URL yet, add it there and in the 6b section below                                                                                                                                                                                        |                                                                                                                                                                                                                                                                                                                                               |
| 6c        | Dead letter queue `stash-links-dlq`: checked or created by the 6c build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here)                                                                                                                                                           | done (2026-12-20, MCP GET: missing; MCP POST created `stash-links-dlq`, id `5ec54a0fe31940ba874936dfed794570`, retention 86400 s)                                                                                                                                                                                                             |
| 6c        | Locally: `npm run dev`, save a link in the page (shows `Saved.`); stop the dev server and save again, an error shows instead of hanging                                                                                                                                                                                       |                                                                                                                                                                                                                                                                                                                                               |
| 6c        | After the CI deploy: Workers & Pages → stash-edge → Observability: save a link, check the JSON log lines (`link_saved`, `link_done`), one trace, and that Issues is on; Queues → `stash-links-dlq` exists. If the deploy rejects `issues` or `traces` on Workers Free, note it                                                |                                                                                                                                                                                                                                                                                                                                               |
| 6c        | Dead letters: Queues → `stash-links-dlq` → Messages, re-send to `stash-links` by hand; messages stay at most 24 hours on Workers Free                                                                                                                                                                                         |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | Remote D1 `my-stash-staging` and queues `stash-links-staging`, `stash-links-staging-dlq`: checked or created by the 13 build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here)                                                                                                      | done (2026-12-21, MCP: none existed, all three created; D1 `my-stash-staging` id `ef9e2f5e-9074-4346-af27-de90377d9b42`; queue `stash-links-staging` id `03537e07ea1845d7b1c4a6923aea901e`; queue `stash-links-staging-dlq` id `1d320f23b9ee42c19b91fb0563ce1f48`, its first POST returned HTTP 500 and created nothing, the retry succeeded) |
| 13 (#3)   | Cloudflare dashboard → API Tokens → Create a second token for staging and previews (same permissions as the production one: Workers Scripts Edit, D1 Edit, Queues Edit). A separate token can be revoked without touching production                                                                                          |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | GitHub → Settings → Environments → New environment `staging`, deployment branches: `main` only, no reviewers (used by `deploy-staging`)                                                                                                                                                                                       |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | GitHub → Settings → Environments → New environment `preview`, deployment branches: all branches, **Required reviewers: you** (recommended: pull request code, also from unattended runs, gets an account-wide token only after you approve the run; the required check `check` does not wait for it)                          |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | `gh secret set CLOUDFLARE_API_TOKEN --env staging`, `gh secret set CLOUDFLARE_ACCOUNT_ID --env staging`, and the same two with `--env preview` (the staging token)                                                                                                                                                            |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | `gh variable set STAGING_ENABLED --body true` (turns on `deploy-staging`, `preview`, `preview-cleanup`; until then they are skipped)                                                                                                                                                                                          |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | After 13's merge (so `env.staging` exists on main): `cp docs/ci/ci.yml .github/workflows/ci.yml`, commit on a branch, pull request; its merge runs `deploy` (`--env production`) and the first `deploy-staging`. Then change `test/delivery-ci.test.ts` to read `../.github/workflows/ci.yml?raw` and delete `docs/ci/ci.yml` |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | After the first `deploy-staging`: `npx wrangler secret put TURNSTILE_SECRET --env staging` and `npx wrangler preview base-config secret put TURNSTILE_SECRET --env staging`, both with the test secret `1x0000000000000000000000000000000AA`                                                                                  |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | Open a pull request: the `preview` job summary shows `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev`; save a link there, it reaches `done` (processed by staging); the production list does not show it; close the pull request, `preview-cleanup` deletes the preview                                               |                                                                                                                                                                                                                                                                                                                                               |
| 13 (#3)   | `gh repo edit --description "Read-it-later app on Cloudflare's Developer Platform: Workers, D1, Queues, Workflows, Workers AI, Vectorize, Durable Objects" --add-topic cloudflare-workers --add-topic durable-objects --add-topic workflows --add-topic rag --add-topic agents --add-topic mcp`                               |                                                                                                                                                                                                                                                                                                                                               |
| fu2 (#23) | No remote command. Locally: `npm run dev`, block `challenges.cloudflare.com` in the browser's devtools, reload, save a link: the page says "The bot check did not load. Reload the page and try again." and nothing is saved; unblock, reload, save: `Saved.`                                                                 |                                                                                                                                                                                                                                                                                                                                               |

### 6c. Platform fixes (right after 6b): done (#2)

Done: all items below, each with a test (`test/queue.test.ts`, `test/fetch-page.test.ts`, `test/links.test.ts`,
`test/process-link.test.ts`, `test/log.test.ts`, `test/reply.test.ts`, `test/config.test.ts`). New modules:
`src/log.ts`, `src/fetch-page.ts`, `public/app.js`, `public/reply.js`. Remote DLQ created through the MCP server.

- Queue consumer: `createBatch()` for the batch; remove the create + get workaround; keep the test for repeated delivery.
  The retry test in `test/queue.test.ts` fakes `create` and asserts its message; adapt its fake to `createBatch()`.
- Add the dead letter queue `stash-links-dlq` to the consumer config; the queue is created through the Cloudflare MCP server.
- `wrangler.jsonc`: Workers Logs, Traces (sampled, for example 10%) and Issues on.
- A small `log()` helper for structured JSON logs; use it in the handlers and the Workflow; never log secrets or `env`.
- Bugs already on `main`, found by #1's review and added here (see the decisions log, 2026-12-20), each with a test:
  - the title fetch refuses private, loopback and link-local addresses, also after a redirect (SSRF);
  - the title fetch reads at most 512 KB of the page;
  - a siteverify network error or a reply that is not JSON gives 403 `bot_check_failed`, not 500;
  - a failed queue send marks the new link `failed` with the reason in `error`, instead of leaving it `queued`;
  - marking a link failed runs in its own `step.do()` with retries, so a temporary D1 error does not leave it `processing`;
  - the save form shows an error when the API answers with something other than JSON.
- fu2 (#23), follow-ups from #2, each with a test: a link whose message fails its last delivery (and goes to
  `stash-links-dlq`) is marked `failed`, not left `queued`; a `failed` link saved again is queued again under a new id
  (200); the siteverify call times out after 5 s (403); the form says "The bot check did not load. Reload the page and
  try again." when the Turnstile script did not load; the name-only limit of the SSRF check is written down in
  `src/fetch-page.ts`. New modules: `src/link-status.ts`, `public/bot-check.js`.

### 6b. Safety net (do this first)

- Tests: URL normalising; save returns 201 for new and 200 for an existing URL; 400 bad_url; 403 when Turnstile fails;
  429 when the limiter says no; the queue consumer starts a Workflow and treats a repeated delivery as harmless.
- Done (#1): 30 tests in `test/` (setup, URL, links, queue, Workflow), all offline; siteverify is a `fetch` spy.
- Done: commit everything that is in the working tree today (commit 916ba49).
- Create the remote D1, queue and Workflow, apply migrations remotely, set the Turnstile secret, deploy. D1 and queue
  exist (checked in #1); the Workflow, migrations and deploy come from the CI `deploy` job; the secret is Ahmad's step.
  Live URL (live after the first CI deploy): https://stash-edge.aqasim81.workers.dev

## Decisions log

Write one line per decision: what, why, what the alternative was. These are the answers to "why did you choose X?".

- Pull request previews with `wrangler preview` on staging bindings (#3): Cloudflare's current way for pull requests;
  previews use `my-stash-staging`, `stash-links-staging` and `process-link-staging`, and are deleted when the pull
  request closes. Alternative: `versions upload --preview-alias` (production bindings, URLs expire after 30 days) or
  Workers Builds (no check that blocks the merge).
- Top level of `wrangler.jsonc` = an exact copy of production (#3): local dev and tests need no change, and a bare
  `wrangler deploy` stays harmless. Alternative: top level = staging, which a bare deploy would push onto the
  production Worker name.
- A deployed staging Worker `stash-edge-staging`, from `main`, next to production (#3): previews never consume queues,
  so staging's consumer and Workflow process links saved in previews. Alternative: previews only, links stay `queued`.
- Previews wait for `check` and for Ahmad's approval (GitHub Environment `preview`) (#3): a Cloudflare token cannot be
  limited to one Worker, and pull request code (its lockfile too) runs with it. Alternative: previews start at once.
- Preview URL in the job summary (#3): no `pull-requests: write` needed. Alternative: a pull request comment.
- `STAGING_ENABLED` gates the staging and preview jobs (#3): the copied workflow stays green until the staging setup is
  done. Alternative: reuse `DEPLOY_ENABLED`.
- The new workflow ships as `docs/ci/ci.yml` for Ahmad to copy (#3): sessions cannot write `.github/`.

- All issues in one go (2026-12-18): `scripts/auto/run_all.sh` runs the issues in dependency order and turns on
  GitHub auto-merge for each finished pull request, so GitHub merges once the required check `check` is green and the
  next issue can start. Alternative: Ahmad merges each pull request by hand, which keeps a person trying each change
  but stops the chain after every issue.
- Runner sessions create Cloudflare resources through the Cloudflare MCP server (2026-12-18), not Ahmad by hand: the
  queue needs no stops for buckets, indexes or namespaces. Limits: no deletes, no Worker deploys (CI does those), no
  SQL on remote D1, no secrets, tokens, billing, zones or DNS, and every call is logged. Alternative: let the CI deploy
  job create missing resources with its scoped token (no session ever has account access), or manual slices.
- The queue files follow-up issues (2026-12-20): the `## Follow-ups` lines of each pull request (problems
  found outside the issue's own change, follow-ups from the plan, reviewer suggestions not taken) become one issue
  `[fu<n>]`, at most 10 items, that runs before the next issue; no follow-ups of follow-ups. Alternative: list them
  only and move them by hand, as was done for 6c.
- Six bugs already on `main`, found by #1's review, go into 6c (2026-12-20): SSRF and no size limit in the title
  fetch, a 500 on a bad siteverify reply, links stuck at `queued` or `processing`, and the form hanging on a reply that
  is not JSON. 6c already touches the queue, the Workflow and the handlers, and runs next. Alternative: a separate
  bug-fix issue after 6c.
- `createBatch` object form, duplicates by error code (#2): one call per batch, no extra `get`; codes `10405`/`10415`
  mean "already started" and are acked; a message with another error code is retried on its own. Alternative:
  `create` + `get` per message (the old workaround), or the deprecated array form, which hides duplicates silently.
- A thrown `createBatch` retries the batch with a delay (#2): `retryAll({ delaySeconds })`, 30 s × 2^(attempts−1), at
  most 300 s, so a 429 from the creation rate limit can clear before the 3 deliveries are used up. Alternative:
  rethrow, which retries at once and can send the batch to the DLQ quickly.
- SSRF check in the app for IP literals and `localhost` on every redirect hop, no DNS lookup (#2): deployed Workers
  already refuse hostnames that resolve to private addresses (error 1016), and `node:dns` needs `nodejs_compat`.
  Alternative: a DoH lookup to 1.1.1.1 before each hop (one more outside call, still open to DNS rebinding).
- The 512 KB page cap truncates, not fails (#2): the `<title>` is near the top, so a big page still gets a title.
  Alternative: fail the link when the page is larger.
- A failed queue send answers 201 with a `failed` link (#2): the row exists and the page shows why. Alternative: remove
  the row and answer 503 so the user can try again (re-saving a `failed` link is a follow-up).
- Page script as ES modules in `public/` (#2): `readReply` is unit tested in the Workers test pool without a DOM.
  Alternative: keep the inline script and test it only by hand.
- `log()` takes only primitive fields (#2): the type system stops `env` or an object with secrets from being logged.
- Traces sampled at 10% (#2): enough for a demo trace while staying inside the Free plan's 0.5 GB a day. Alternative:
  100% while traffic is tiny.
- Last delivery marks the row, the DLQ keeps the message (#23): on the delivery with `attempts > max_retries` a
  failing message marks its `queued` row `failed` (`delivery_failed: ...`) and is still retried, so it lands in
  `stash-links-dlq` for inspection and replay. Alternative: a consumer on `stash-links-dlq` that marks the rows, which
  also covers a crashed consumer but takes the messages out of the DLQ.
- Re-saving a `failed` link queues it again under a new id (#23): answers 200 like any saved URL. A new id, because
  Workflow instance ids stay taken for the retention period after the instance ends. Alternatives: keep the id and
  `restart()` the old instance, or an `attempt` column for the Workflow id (a migration).
- Siteverify times out after 5 s (#23): `AbortSignal.timeout(5000)`; a timeout is a failed bot check (403), not a
  hanging save. Alternative: no timeout, the save waits as long as the runtime lets the fetch run.
- The page checks that Turnstile loaded before it saves (#23): a clear message instead of "Could not reach the
  server.". Alternative: send the save without a token and show the API's `bot_check_failed`.
- SSRF check stays name-only, the limit is written down (#23): deployed Workers refuse names that resolve to private
  addresses; the day the Worker gets private network reach, resolve then check every address before each hop.
  Alternative: a DoH lookup now (one more outside call per hop, still open to DNS rebinding).

- CI/CD on GitHub Actions, not Workers Builds (2026-12-18): one place runs the checks on every pull request, gates the
  merge (required check `check`) and deploys `main` after the checks; the unattended runner waits for the same check.
  The deploy token sits in the GitHub Environment `production`, which only `main` can use, so pull requests (also those
  from runner sessions) never see it. Alternative: Workers Builds, which deploys well but would leave pull requests
  without a check that blocks the merge. Preview URLs per pull request come with 13, with staging resources, because
  previews on production bindings would write to production data.

- Test keys until milestone 12 (Ahmad, 2026-12-18): the first deploy uses Turnstile's always-pass sitekey and secret,
  so the rate limit is the only guard on the live site (PRD section 13). Alternative: a `TURNSTILE_SITEKEY` var served
  by `GET /api/config`, which adds a route and scope.
- Tests set `TURNSTILE_SECRET` in `miniflare.bindings` (#1): the result is the same locally and in CI, and no secret
  file is needed. Alternative: the local secrets file in CI, rejected because it is a secret and runs would differ.
- Links tests use a fake queue producer and an always-allow limiter (#1): the request path is tested on its own, and the
  real local queue would start Workflows that fetch pages. The consumer has its own tests.
- Siteverify mocked with a `vi.spyOn(globalThis, 'fetch')` spy, not MSW (#1): no new dependency; any other outbound
  fetch fails the test.
- `normaliseUrl` in its own module `src/url.ts` (#1): unit tested without exporting internals from the entry point.

- Queue in front of the Workflow: Save must answer in under a second and must survive spikes; the queue absorbs bursts
  and retries delivery, the Workflow gives per-step retries and saved progress.
- Workflow id = link id: a repeated queue delivery cannot start a second run for the same link (at-least-once delivery made harmless).
- D1 as the source of truth for links (relational, one table, SQL for listing and the digest); KV only as a cache.
- 4xx from a site is a NonRetryableError: retrying a 403 or 404 only wastes time and money.
- createBatch in the queue consumer instead of create + get: existing ids come back as error codes, not throws, so duplicates are harmless with fewer calls (Rules of Workflows).
- Dead letter queue after 3 failed deliveries: failed messages are kept for inspection and replay instead of being dropped.
- One service per Workflow step, fixed R2 keys and Vectorize upsert: every step is safe to repeat; screenshots and page text
  go to R2 and steps return only keys, because step results are limited to 1 MiB.
- Browser Run quick actions (/screenshot, /markdown) instead of a full Puppeteer session: less code, and Markdown is better input for summaries and embeddings.
- One Durable Object (StashAgent) per owner, hibernatable WebSockets, RPC notify: Rules of Durable Objects; no global singleton.
- AI Gateway for every AI call: caching, rate limit as a spend cap, fallback model, Guardrails on the chat.
- Built the RAG pipeline (Vectorize + D1) instead of AI Search: control over each step; AI Search is the managed option to weigh for a customer.
- Staging and production environments: previews never touch production data; bindings declared per environment.

## Demo script (fill in as milestones land)

0. Run `npm test -- --run`: about 100 offline tests cover save (201/200/400/403/429), list, queue consumer, Workflow,
   the SSRF check and the 512 KB cap.
1. Save a link on https://stash-edge.aqasim81.workers.dev: show the instant 201 and the status moving queued,
   processing, done.
   1a. Workers & Pages → stash-edge → Observability: the JSON log lines of that save (`link_saved`, `link_done`, filter by
   `linkId`) and one trace through the queue and the Workflow; Queues → `stash-links-dlq` for dead letters.
2. Show the summary and screenshot.
3. Search in plain words.
4. Open AI Gateway: logs and cost of the AI calls.
   4a. Open a pull request: the `preview` job summary shows `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev`;
   a link saved there is processed by staging and never shows up on production; closing the pull request deletes
   the preview.
5. Show the architecture diagram in PRD section 8 and walk one request through it.
