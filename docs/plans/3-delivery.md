# Plan: [13] Delivery: preview URLs, staging and production (#3)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/3-delivery
Spec: PRD.md section 6.11 (Delivery, GitHub Actions)

## Goal

`wrangler.jsonc` has two Wrangler environments, `staging` and `production`, each with its own bindings and its own
resources. Every pull request gets a preview URL (Workers Previews) that runs on the staging resources and is deleted
when the pull request closes, and the CI `deploy` job deploys `--env production`. The README says where the app lives,
how it is deployed and how previews work; the repo has a description and topics.

Sessions cannot change `.github/` (CLAUDE.md, Automated runs). The build writes the new workflow as
`docs/ci/ci.yml`, tested like the rest; Ahmad copies it to `.github/workflows/ci.yml` (manual slice).

## Docs brief

From the docs-researcher, December 2026.

**Wrangler environments**

- Bindings and `vars` are not inherited by an environment (the docs name `queues` and `workflows`; all bindings must
  be declared per environment). `observability`, `assets`, `name`, `workers_dev`, `preview_urls` are inherited.
  [configuration](https://developers.cloudflare.com/workers/wrangler/configuration/),
  [environments](https://developers.cloudflare.com/workers/wrangler/environments/#non-inheritable-keys-and-environments)
- An environment without its own `name` deploys as `<name>-<env>`; set `env.production.name: "stash-edge"` to keep
  the Worker and its URL `stash-edge.aqasim81.workers.dev`. [environments](https://developers.cloudflare.com/workers/wrangler/environments/) (the docs-researcher found it in
  a migration guide whose link the plan-reviewer could not confirm; slice 3's dry run shows the Worker name)
- Cloudflare says: never deploy without `--env` when environments exist. A bare `wrangler deploy` uses the top-level
  config. [best-practices](https://developers.cloudflare.com/workers/best-practices/)
- `wrangler dev` and the Vitest plugin use the top-level config unless told otherwise (`--env`, `CLOUDFLARE_ENV`, the
  plugin's `environment` option). [vitest config](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/)
- `wrangler types` merges all environments into one `Env`; a binding missing in some environment becomes optional, so
  every environment uses the same binding names. [types](https://developers.cloudflare.com/workers/wrangler/commands/workers/#types)

**Per-environment resources**

- Workflow names are unique per account: staging needs `process-link-staging`.
  [changelog](https://developers.cloudflare.com/changelog/post/2026-09-24-workflow-exports/)
- A queue has one active consumer: staging needs its own `stash-links-staging` and DLQ.
  [how queues work](https://developers.cloudflare.com/queues/reference/how-queues-works/)
- Rate limiter `namespace_id` is account-wide and shared by bindings with the same id: staging uses `1002`.
  [rate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- D1 migrations per environment: `npx wrangler d1 migrations apply <db> --remote --env <env>`; `migrations_dir` goes in
  each environment's `d1_databases` entry. [d1 commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/)

**Workers Previews**

- The current feature is `wrangler preview` (Wrangler 4.135.0+; the repo has ^4.170). `versions upload
--preview-alias` now makes "aliased Version URLs" on production bindings that expire after 30 days; Cloudflare says
  to use Previews for pull requests. [changelog](https://developers.cloudflare.com/changelog/post/2026-09-22-worker-previews/),
  [compare](https://developers.cloudflare.com/workers/previews/compare-workflows/),
  [retention](https://developers.cloudflare.com/changelog/post/2026-11-19-workers-pages-version-retention/)
- Per pull request: `npx wrangler preview --env staging --name pr-<n> --json`, URL in `.preview.urls[0]`
  (`<preview-name>-<worker-name>.<sub>.workers.dev`). On close: `npx wrangler preview delete --env staging --name pr-<n>
--skip-confirmation`. [examples](https://developers.cloudflare.com/workers/previews/examples/)
- Settings go in `env.staging.previews` (required, may be empty). It does not inherit the environment's bindings or
  vars: it declares its own `d1_databases`, `queues.producers`, `ratelimits`, `workflows`.
  [configuration](https://developers.cloudflare.com/workers/previews/configuration/)
- In a preview, D1, queue producers and rate limiters are shared with any binding of the same id or name; previews
  never consume queues; a Workflow binding runs the Workflow's deployed code (here: the deployed staging Worker). Only
  Durable Objects are isolated. [resources](https://developers.cloudflare.com/workers/previews/resources/)
- Limits: 100 previews per Worker on Free (500 on Paid); when full, the least recently deployed one is deleted. A
  preview needs workers.dev (on by default). [previews](https://developers.cloudflare.com/workers/previews/)
- Previews do not get the Worker's secrets: `wrangler preview base-config secret put X --env staging` (copied into new
  previews). [configuration](https://developers.cloudflare.com/workers/previews/configuration/)
- Fork pull requests get no secrets; the job checks the head repo is this repo.
  [examples](https://developers.cloudflare.com/workers/previews/examples/)
- Token: "Edit Cloudflare Workers" plus the resources the preview uses (D1, Queues).
  [github actions](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)

Not confirmed in the docs (the build checks with `npx wrangler types` and `npx wrangler deploy --dry-run --env ...`
locally, and notes the result in AI_NOTES.md if it differs): whether `previews` bindings show up in `wrangler types`,
rules for preview names (`pr-<n>` is short, lower case). Confirmed by the plan-reviewer: `workflows` and `ratelimits`
are allowed in `previews`.

## Design

- **Bindings in `wrangler.jsonc`.** Same binding names everywhere (`DB`, `LINKS_QUEUE`, `SAVE_LIMITER`,
  `PROCESS_LINK`), so `Env` stays one type with no optional bindings.

  | Binding        | top level (local dev, tests) | `env.production`                  | `env.staging`                                     | `env.staging.previews`         |
  | -------------- | ---------------------------- | --------------------------------- | ------------------------------------------------- | ------------------------------ |
  | name           | `stash-edge`                 | `stash-edge`                      | `stash-edge-staging`                              | (inherited)                    |
  | `DB`           | `my-stash` (596503a5-…)      | `my-stash` (same id)              | `my-stash-staging` (new id)                       | `my-stash-staging`             |
  | `LINKS_QUEUE`  | `stash-links`                | `stash-links`                     | `stash-links-staging`                             | producer `stash-links-staging` |
  | consumer + DLQ | `stash-links` → `-dlq`       | `stash-links` → `stash-links-dlq` | `stash-links-staging` → `stash-links-staging-dlq` | none (previews never consume)  |
  | `PROCESS_LINK` | `process-link`               | `process-link`                    | `process-link-staging`                            | `process-link-staging`         |
  | `SAVE_LIMITER` | `1001`                       | `1001`                            | `1002`                                            | `1002`                         |

  The top level stays an exact copy of `production`: local dev and the Vitest pool keep working unchanged, and a bare
  `wrangler deploy` (the current `ci.yml` until Ahmad copies the new one) still deploys the same production config.
  `observability`, `assets`, `compatibility_date` and `upload_source_maps` are inherited. Same consumer settings in
  both environments (`max_batch_size` 10, `max_batch_timeout` 5, `max_retries` 3).

- **Files to add or change:**
  - `wrangler.jsonc`: `env.production`, `env.staging` with `previews`; then `npx wrangler types`
    (`worker-configuration.d.ts`).
  - `package.json`: `"deploy": "wrangler deploy --env production"`, so a hand deploy never uses the top level.
  - `docs/ci/ci.yml` (new): the proposed `.github/workflows/ci.yml`, a full file Ahmad copies:
    - `on.pull_request.types: [opened, synchronize, reopened, closed]`. A comment says that a `closed` event cancels a
      still-running `preview` run of the same pull request (top-level concurrency), which is harmless.
    - `check`: same name, same steps (`npm ci`, `npm run check`, `npx vitest run`; code review dropped the stale `--passWithNoTests`); its only new
      condition is `if: github.event.action != 'closed'` (it still runs on every push and on opened, synchronize,
      reopened).
    - `deploy` (main, after `check`, Environment `production`, gate `vars.DEPLOY_ENABLED == 'true'` kept as today):
      `npx wrangler d1 migrations apply my-stash --remote --env production`, then `npx wrangler deploy --env production`.
    - `deploy-staging` (new, main, after `check`, Environment `staging`, gate `vars.STAGING_ENABLED == 'true'`, its own
      concurrency group): migrations on `my-stash-staging --remote --env staging`, then `npx wrangler deploy --env
staging`. It runs next to `deploy`, not before it, so a staging failure never holds up production. It keeps the
      staging Worker, its queue consumer and the `process-link-staging` Workflow on `main`'s code, which previews call.
    - `preview` (new, pull request not closed, head repo = this repo, `needs: check`, Environment `preview`, gate
      `vars.STAGING_ENABLED == 'true'`, concurrency per pull request, cancel in progress): `npm ci` without the token,
      then staging migrations, then `npx wrangler preview --env staging --name pr-${{ github.event.pull_request.number
}} --json > /tmp/preview.json`; the URL (`jq -r '.preview.urls[0]'`) goes to the job summary
      (`$GITHUB_STEP_SUMMARY`) and a `::notice`.
    - `preview-cleanup` (new, pull request `closed`, same repo, Environment `preview`, gate `STAGING_ENABLED`):
      `npx wrangler preview delete --env staging --name pr-<n> --skip-confirmation`.
    - Two GitHub Environments hold the staging token: `staging` (deployment branch `main` only, no reviewers) and
      `preview` (all branches, **required reviewer Ahmad**), so pull request code gets the token only after `check`
      passed and Ahmad approved the run. `production` is unchanged.
    - The token is only in the `env:` of the wrangler steps, never in `npm ci`; actions pinned to commit SHAs in every
      job that has a token, as today; `permissions: contents: read`.
  - `README.md`: live URL (drop "live after the first CI deploy" only if Ahmad's slice confirms it), sections "Deploy"
    (CI deploys `main` with `--env production`; staging; the hand command `npm run deploy`) and "Previews" (each pull
    request gets `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev` on staging data, deleted on close, links
    saved there are processed by the staging Worker on `main`'s code).
  - New `test/delivery-config.test.ts`, `test/delivery-ci.test.ts`, `test/delivery-readme.test.ts` (one per slice, so
    each slice ends green), JSONC scanner shared with `test/config.test.ts`: the tests below.
  - `PROGRESS.md`: decisions log lines (ship stage), commands for Ahmad, milestone 13 status.
- **Request flow in a preview:** browser → preview Worker (pull request code) → D1 `my-stash-staging` → queue
  `stash-links-staging` → deployed `stash-edge-staging` consumer (main's code) → Workflow `process-link-staging`.
  Production data is never touched.
- **Decisions and the alternative considered** (for the decisions log):
  - `wrangler preview` with staging bindings, not `versions upload --preview-alias` (production bindings, 30-day
    expiry) and not Workers Builds (no merge-blocking check).
  - Top level = a copy of production; alternative: top level = staging, which would make a bare deploy write staging
    config onto the production Worker name.
  - A deployed staging Worker from `main`; alternative: previews only, then links saved in a preview would sit in the
    staging queue with no consumer.
  - Preview URL in the job summary; alternative: a pull request comment, which needs `pull-requests: write`.
  - Previews wait for `check` and for Ahmad's approval (Environment `preview`); alternative: previews start at once,
    with pull request code holding an account-wide token unread.

## Tests (written first)

`wrangler.jsonc`, `docs/ci/ci.yml`, `package.json` and `README.md` are read as text with `?raw` (as in
`test/config.test.ts`); the JSONC scanner there is reused (moved to `test/helpers.ts` or exported, test-writer's
choice). YAML is checked by job: the test cuts `docs/ci/ci.yml` into job blocks at the two-space `<name>:` lines under
`jobs:` and asserts on the text of each block; no YAML dependency. One test file per slice, so a missing `?raw` file
never fails the tests of an earlier slice: `test/delivery-config.test.ts` (`wrangler.jsonc`, `package.json`; green
after slice 3), `test/delivery-ci.test.ts` (`docs/ci/ci.yml`; slice 4), `test/delivery-readme.test.ts` (`README.md`;
slice 5).

| Acceptance criterion                                                | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environments `staging` and `production`, each with its own bindings | `test/delivery-config.test.ts`: `env.staging` and `env.production` both declare `d1_databases`, `queues.producers`, `queues.consumers`, `workflows`, `ratelimits`, with binding names `DB`, `LINKS_QUEUE`, `PROCESS_LINK`, `SAVE_LIMITER` (same set as the top level)                                                                                                                                                                                                                                                                                                                                                                                |
| … and their own resources (not shared)                              | `test/delivery-config.test.ts`: staging and production differ in `database_id`, `database_name`, producer queue, consumer queue, `dead_letter_queue`, workflow `name`, `namespace_id`; staging's DB id is not the production id `596503a5-2c20-4867-a2e3-7afa6a5982ee` and not empty                                                                                                                                                                                                                                                                                                                                                                 |
| Production keeps the live Worker                                    | `test/delivery-config.test.ts`: `env.production.name` is `stash-edge`; `env.staging.name` is `stash-edge-staging`; production bindings equal the top level's (so a bare deploy changes nothing)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Both consumers have a DLQ and 3 retries                             | `test/delivery-config.test.ts`: staging consumer `dead_letter_queue` `stash-links-staging-dlq`, production `stash-links-dlq`; both `max_retries` equal `QUEUE_MAX_RETRIES`                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Previews use the staging resources                                  | `test/delivery-config.test.ts`: `env.staging.previews` declares `DB`, `LINKS_QUEUE` (producer only, no consumers), `SAVE_LIMITER`, `PROCESS_LINK`, each with the staging value; no value anywhere in `previews` equals a production id or name                                                                                                                                                                                                                                                                                                                                                                                                       |
| Preview per pull request from CI, removed on close                  | `test/delivery-ci.test.ts`: the `pull_request` trigger lists `closed`; job `preview` runs `wrangler preview --env staging --name pr-${{ github.event.pull_request.number }}`, has a head-repo check, `needs: check`, `environment: preview`, the `STAGING_ENABLED` gate, and is skipped on `closed`; job `preview-cleanup` runs `wrangler preview delete --env staging --name pr-` with `--skip-confirmation` only on `closed`, with `environment: preview` and the `STAGING_ENABLED` gate                                                                                                                                                           |
| `deploy` deploys `production`                                       | `test/delivery-ci.test.ts`: job `deploy` has `environment: production`, keeps the gate `vars.DEPLOY_ENABLED == 'true'`, runs `d1 migrations apply my-stash --remote --env production` and `wrangler deploy --env production`, only on push to `main`; job `deploy-staging` runs migrations and deploy with `--env staging`, `environment: staging`, only on push to `main`, with the gate `vars.STAGING_ENABLED == 'true'`; no job other than `deploy` names `environment: production`; no `wrangler deploy` line without `--env`; `check` has no `secrets.`; every `CLOUDFLARE_API_TOKEN` sits under a step that runs `npx wrangler` (not `npm ci`) |
| Hand deploy is production                                           | `test/delivery-config.test.ts`: `package.json` `scripts.deploy` is `wrangler deploy --env production`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| README: live URL, deploy, previews                                  | `test/delivery-readme.test.ts`: `README.md` contains `https://stash-edge.aqasim81.workers.dev`, a `## Deploy` heading with `--env production`, a `## Previews` heading with `pr-<n>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Required check `check` survives the copy                            | `test/delivery-ci.test.ts`: a job named `check` exists, its `if:` (if any) only excludes `closed` (no `push`/`main`/`opened`/`synchronize` condition), and it runs `npm ci`, `npm run check` and `npx vitest run`; it has no `needs:`                                                                                                                                                                                                                                                                                                                                                                                                                |
| Repo description and topics                                         | not tested: manual slice 7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Existing tests keep passing                                         | `test/config.test.ts` unchanged cases still read the top level; `npm test -- --run` and `npm run check` green                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## Slices

- [x] 1. The test-writer writes the tests in the table (new `test/delivery-config.test.ts`, `test/delivery-ci.test.ts`,
      `test/delivery-readme.test.ts`, JSONC scanner shared). Committed while failing.
- [x] 2. Remote staging resources with the Cloudflare MCP server, one request per call, GET first, reuse if present:
      `GET /accounts/${accountId}/d1/database` → if `my-stash-staging` is missing, `POST /accounts/${accountId}/d1/database`
      with `{ name: 'my-stash-staging' }`; `GET /accounts/${accountId}/queues` → if missing, `POST
/accounts/${accountId}/queues` with `{ queue_name: 'stash-links-staging' }` and with
      `{ queue_name: 'stash-links-staging-dlq' }`. Record names and ids in this plan and in PROGRESS.md "Commands for
      Ahmad" (done). The Workflow `process-link-staging` and the staging Worker are created by the first `deploy-staging`
      run. If an MCP call is refused, end with `BLOCKED: staging D1 or queues cannot be created through the Cloudflare
MCP server` (no placeholder id: a staging config without a real id cannot be deployed).
      Done 2026-12-21: none existed; created D1 `my-stash-staging` (`ef9e2f5e-9074-4346-af27-de90377d9b42`), queues
      `stash-links-staging` (`03537e07ea1845d7b1c4a6923aea901e`) and `stash-links-staging-dlq`
      (`1d320f23b9ee42c19b91fb0563ce1f48`; first POST returned HTTP 500 and created nothing, checked by GET, retry ok).
- [x] 3. `wrangler.jsonc`: `env.production`, `env.staging` with `previews`, the staging D1 id from slice 2; `npx wrangler
types`. Check locally with `npx wrangler deploy --dry-run --env production --outdir /tmp/stash-prod` and
      `--env staging --outdir /tmp/stash-staging` (no upload). `package.json` deploy script.
      `test/delivery-config.test.ts` green.
- [x] 4. `docs/ci/ci.yml`: the full proposed workflow (Design). `test/delivery-ci.test.ts` green.
- [x] 5. `README.md` sections Deploy and Previews; PROGRESS.md: milestone 13 status, Commands for Ahmad updated.
      `test/delivery-readme.test.ts` green; all tests and `npm run check` green.
- [ ] 6. (manual) Ahmad: GitHub and Cloudflare setup, then copy the workflow (commands below, in this order). The
      first previews may fail to save or process links until the first `deploy-staging` has created
      `process-link-staging` and the two Turnstile secrets are set. After that, a pull request shows a preview URL in
      the `preview` job summary; closing it runs `preview-cleanup`. Last: point `test/delivery-ci.test.ts` at
      `.github/workflows/ci.yml` and delete `docs/ci/ci.yml` (in the same pull request as the copy, or the next one).
- [ ] 7. (manual) Ahmad: repo description and topics (`gh repo edit`, below).

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                      | Done |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 13        | Remote D1 `my-stash-staging` and queues `stash-links-staging`, `stash-links-staging-dlq`: checked or created by the 13 build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here)                                                                                                     | yes  |
| 13        | Cloudflare dashboard → API Tokens → Create a second token for staging and previews (same permissions as the production one: Workers Scripts Edit, D1 Edit, Queues Edit). A separate token can be revoked without touching production                                                                                         |      |
| 13        | GitHub → Settings → Environments → New environment `staging`, deployment branches: `main` only, no reviewers (used by `deploy-staging`)                                                                                                                                                                                      |      |
| 13        | GitHub → Settings → Environments → New environment `preview`, deployment branches: all branches, **Required reviewers: you** (recommended: pull request code, also from unattended runs, gets an account-wide token only after you approve the run; the required check `check` does not wait for it)                         |      |
| 13        | `gh secret set CLOUDFLARE_API_TOKEN --env staging`, `gh secret set CLOUDFLARE_ACCOUNT_ID --env staging`, and the same two with `--env preview` (the staging token)                                                                                                                                                           |      |
| 13        | `gh variable set STAGING_ENABLED --body true` (turns on `deploy-staging`, `preview`, `preview-cleanup`; until then they are skipped)                                                                                                                                                                                         |      |
| 13        | After the merge (so `env.staging` exists on main): `cp docs/ci/ci.yml .github/workflows/ci.yml`, commit on a branch, pull request; its merge runs `deploy` (`--env production`) and the first `deploy-staging`. Then change `test/delivery-ci.test.ts` to read `../.github/workflows/ci.yml?raw` and delete `docs/ci/ci.yml` |      |
| 13        | After the first `deploy-staging`: `npx wrangler secret put TURNSTILE_SECRET --env staging` and `npx wrangler preview base-config secret put TURNSTILE_SECRET --env staging`, both with the test secret `1x0000000000000000000000000000000AA`                                                                                 |      |
| 13        | Open a pull request: the `preview` job summary shows `https://pr-<n>-stash-edge-staging.aqasim81.workers.dev`; save a link there, it reaches `done` (processed by staging); the production list does not show it; close the pull request, `preview-cleanup` deletes the preview                                              |      |
| 13        | `gh repo edit --description "Read-it-later app on Cloudflare's Developer Platform: Workers, D1, Queues, Workflows, Workers AI, Vectorize, Durable Objects" --add-topic cloudflare-workers --add-topic durable-objects --add-topic workflows --add-topic rag --add-topic agents --add-topic mcp`                              |      |

## Risks and open questions

- **Preview job runs pull request code with a Cloudflare token.** A Cloudflare API token cannot be limited to one
  Worker, so the staging token could also change production. Same-repo pull requests only (runner sessions included);
  `npm ci` runs without the token, but `wrangler` and `wrangler.jsonc` come from the pull request. The tests catch a
  `previews` block that points at production. Mitigation in the design: `preview` needs `check`, and the `preview`
  Environment has Ahmad as required reviewer, so no pull request code gets the token unread (each preview waits for a
  click; the required check `check` and auto-merge are not affected).
- **Pull request migrations run on staging D1 before the merge.** A migration that is later changed leaves staging
  out of step with `main`; staging data is disposable. Alternative: migrations only from `main`, but then a preview
  whose code needs a new column fails.
- **Previews share staging's queue, D1 and rate limiter**, and their Workflow runs main's code. A pull request that
  changes the Workflow or the consumer is not shown end to end in its preview; tests cover those.
- **Until Ahmad copies `docs/ci/ci.yml`**, CI still runs a bare `wrangler deploy`. Safe, because the top level is a copy
  of production (tested). The test reads `docs/ci/ci.yml`, not `.github/workflows/ci.yml`; Ahmad points it at the real
  file after the copy (manual slice 6, not a follow-up issue, which the queue would run before the copy).
- **Not confirmed in docs:** preview bindings in `wrangler types`. Slice 3 checks with `npx wrangler types` and the
  dry runs. If the project hook refuses the `wrangler deploy --dry-run` commands, the build relies on `npx wrangler
types` and the config tests, and notes it in AI_NOTES.md.
- **`preview-cleanup` also waits for Ahmad's approval** (Environment `preview`), also after an auto-merge. A preview
  left behind costs nothing and is dropped when the 100-preview limit is reached.
- 100 previews per Worker on Free; old ones are dropped first, cleanup keeps the count low.
- **Staging migrations can race** (ship review): `deploy-staging` on main and a `preview` run can apply migrations
  to `my-stash-staging` at the same time; one may fail and is simply re-run. Staging data is disposable.
- **Preview Workflow binding has no `script_name`** (ship review): the docs say a preview's Workflow binding runs the
  deployed staging Worker's code. Check on the first preview that `process-link-staging` stays on the staging Worker.

## Auto-decisions

1. **The CI change ships as `docs/ci/ci.yml` for Ahmad to copy.** Why: sessions cannot write `.github/` (guard), and
   the issue is otherwise buildable and testable. Alternative: stop the run (BLOCKED) until Ahmad edits `ci.yml`.
2. **`wrangler preview` (Workers Previews) with an `env.staging.previews` block.** Why: current Cloudflare guidance for
   pull requests, staging bindings, deleted on close. Alternative: `versions upload --preview-alias` (production
   bindings, URLs expire after 30 days).
3. **Top level = exact copy of production.** Why: local dev and tests need no change, and a bare deploy is harmless
   during the switch. Alternative: top level = staging or a local-only name.
4. **A deployed staging Worker `stash-edge-staging`, deployed from `main` in parallel with production.** Why: previews
   cannot consume queues; staging's consumer and Workflow process links saved in previews. Alternative: previews only,
   links stay `queued`.
5. **Preview name `pr-<number>`, URL in the job summary.** Why: short, stable per pull request, no write permission
   needed. Alternative: a pull request comment (`pull-requests: write`).
6. **Two GitHub Environments with a separate staging token: `staging` (main only) and `preview` (all branches,
   required reviewer Ahmad), and `preview` needs `check`.** Why: production's token stays limited to `main`, and pull
   request code (also from unattended runs) never runs with a Cloudflare token unread. Alternative: one `staging`
   Environment for all branches with no reviewer (previews start at once, but any same-repo pull request holds an
   account-wide token).
7. **Staging migrations also run from pull requests.** Why: a preview needs its schema. Alternative: only from `main`.
8. **Repo description and topics are a manual slice.** Why: the guard blocks `gh repo` in sessions.
9. **Staging rate limiter `namespace_id` 1002, DLQ `stash-links-staging-dlq`.** Why: own counters and dead letters per
   environment. Alternative: share 1001 (staging traffic would count against production's limit).
10. **A repository variable `STAGING_ENABLED` gates `deploy-staging`, `preview` and `preview-cleanup`; `deploy` keeps
    `DEPLOY_ENABLED`.** Why: the copied file stays green until the staging setup is done, like `DEPLOY_ENABLED` did for
    production. Alternative: reuse `DEPLOY_ENABLED` (production would wait for staging setup, or previews fail red).
11. **Build: the dry runs of slice 3 were replaced by `npx wrangler types` and `npx wrangler dev --env staging` /
    `--env production`.** Why: the runner guard blocks every `wrangler deploy`, dry run included. Both environments
    load with their own bindings and no config warning; `Env` is unchanged (noted in AI_NOTES.md). Alternative: stop
    the run until Ahmad runs the dry runs by hand.
12. **Build: `preview-cleanup` checks out the base branch (`github.event.pull_request.base.ref`), not the pull
    request.** Why: after a merge the pull request's merge ref may be gone, and the job that holds the token then runs
    no pull request code. Alternative: the default checkout of the pull request's merge commit.
13. **Build: `previews.d1_databases` also carries `migrations_dir`.** Why: the same entry as staging's, so the two
    cannot drift. Alternative: leave it out (previews never apply migrations themselves).
14. **Build: the README keeps "(live after the first CI deploy)" next to the live URL.** Why: the plan drops it only
    after Ahmad's slice confirms the deploy. Alternative: drop it now.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES

Must fix:

1. Slices cannot each end green: `test/delivery.test.ts` imports `docs/ci/ci.yml?raw` and `README.md?raw`, and `docs/ci/ci.yml`
   does not exist until slice 4. A failed `?raw` import fails the whole file, so slice 3 cannot have "config tests green".
   Split the tests by slice, e.g. `test/delivery-config.test.ts` (wrangler.jsonc, package.json), `test/delivery-ci.test.ts`
   (docs/ci/ci.yml) and `test/delivery-readme.test.ts` (README), and name the file each slice turns green.
2. The `DEPLOY_ENABLED` gate is missing. Today `deploy` runs only when `vars.DEPLOY_ENABLED == 'true'`. The Design and the
   tests drop it without saying so. Keep it on `deploy` and test it there. Gate `deploy-staging`, `preview` and `preview-cleanup`
   too (same variable or a new `STAGING_ENABLED`, recorded in Commands for Ahmad). Otherwise the pull request that copies
   the file, and every pull request before staging is set up, runs red jobs with no secrets or Worker.
3. Preview job and token in unattended runs: under run_all.sh, nobody reads pull request code before `preview` runs
   `npx wrangler` (from the pull request's lockfile) with an account-wide Workers token that can also change production.
   That gets around the guard's "remote wrangler blocked" rule. In Commands for Ahmad, make required reviewers on the
   `staging` GitHub Environment the recommended default, not an option ("may add"). Add `needs: check` to `preview`, so pull
   request code only gets the token after the checks pass.
4. Test that `check` is kept as is: the job is still named `check`, has no `if:` that skips it on pushes or on
   opened/synchronize, and runs `npm ci`, `npm run check` and `npx vitest run`. It is the required status check, and a typo
   in the copied file would block every merge.

Suggestions:

- The docs confirm that `workflows` and `ratelimits` are allowed in `previews` (Previews configuration, "What goes in the
  previews block"; Resources, Workflows). Remove that item from "Not confirmed" and from Risks.
- Slice 2 fallback: a placeholder D1 id gives a staging config that cannot be deployed. If the MCP call is refused, end
  with BLOCKED instead of a placeholder check, or make clear that the "not empty" test then fails on purpose.
- Do not file "point the test at `.github/workflows/ci.yml`" as a `## Follow-ups` item. The queue would run it next,
  before Ahmad copies the file. Make it a line in Commands for Ahmad (or manual slice 6).
- On the pull request that copies the file, `preview` runs before `deploy-staging` has ever created `process-link-staging`
  or the TURNSTILE secrets. Note in slice 6 that the first preview may fail to save links until those steps are done.
- Adding `closed` to the triggers means a close event cancels an in-progress `preview` run of the same pull request (top-level
  concurrency). This is harmless, but say it in a comment in `docs/ci/ci.yml`.

All other points check out: every acceptance criterion has a design element and a test, or a manual slice. The plan
matches PRD 6.11. The previews block, preview delete with `--env` and `--skip-confirmation`, and env non-inheritance match
current docs. Remote steps are manual or use the allowed Cloudflare MCP calls.

### Plan re-review (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

All four must-fix items are resolved:

1. Tests split into `test/delivery-config.test.ts` (slice 3), `test/delivery-ci.test.ts` (slice 4) and
   `test/delivery-readme.test.ts` (slice 5). Each slice names the file it turns green.
2. `deploy` keeps `vars.DEPLOY_ENABLED == 'true'` (tested). `deploy-staging`, `preview` and `preview-cleanup` are
   gated by `vars.STAGING_ENABLED` (tested). The gate is in Commands for Ahmad and in Auto-decision 10.
3. `preview` has `needs: check` and `environment: preview`, and both are tested. The `preview` Environment with Ahmad
   as required reviewer is the default in Commands for Ahmad, Risks and Auto-decision 6.
4. A test checks that `check` keeps its name, has no `needs:`, has an `if:` that only excludes `closed`, and runs
   `npm ci`, `npm run check` and `npx vitest run`.

The Design, tests table, slices, Commands for Ahmad and Auto-decisions agree. Gates, Environments and secrets match.
All five earlier suggestions were taken. No remote command is run by a session other than the allowed MCP D1/queue
calls in slice 2.

Suggestions:

- `preview-cleanup` also runs in the `preview` Environment, so every closed pull request (including auto-merged ones)
  waits for Ahmad's approval before its preview is deleted. Unapproved runs leave previews behind (the 100 limit
  drops the oldest). Say this in the Commands for Ahmad row for `preview`, or accept it in Risks.
- The project Bash hook may refuse the slice 3 dry runs (it matches deploy commands). If it does, rely on
  `npx wrangler types` and the config tests, and note the result in AI_NOTES.md. Do not work around the hook.
- Docs brief line 28: the link `developers.cloudflare.com/cf/wrangler/migrate/` looks wrong. Check it, or cite the
  environments page instead.
