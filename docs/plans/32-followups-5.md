# Plan: [fu5] Follow-ups from #5 (#32)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/32-followups-5
Spec: PRD.md sections 6.2 step 4, 6.7b (AI Gateway policy: "a fallback model through routing"), 12 (empty summary is
allowed); plan `docs/plans/5-ai-summary.md` (Auto-decisions 1, 12, 13 and its Follow-ups); pull request #31.

## Goal

Five small fixes found by the run of #5, each with a test: permanent Workers AI errors (5028, 5035, 3036) are no
longer retried; the decision on "fallback through routing" is recorded and a dynamic-route trial is handed to Ahmad;
`summarise` makes two typed `ai.run` calls instead of `inputs as never`; a Workflow test checks the
`summary_fallback` log with `reason: 'summary_empty'`; the demo-step test also names the gateway `stash`.

## Docs brief

From the docs-researcher, 2026-12-21.

**Workers AI errors** ([errors](https://developers.cloudflare.com/workers-ai/platform/errors/))

- 3036: HTTP 429, "You have used up your daily free allocation of 10,000 neurons…" (reads as account-wide: a second
  Workers AI model fails too; the docs do not say so outright). 5028: 410, "<model> was deprecated on <date>". 5035:
  403, "Model requires Workers Paid plan". 3040: 429, "Capacity temporarily exceeded, please try again". 3007: 408,
  timeout.
- Through a gateway the error "can come back as `AiGatewayError: <CODE>: <MESSAGE>`". Without a gateway the docs do
  not give the message format; the generated types only declare empty `InferenceUpstreamError` / `AiInternalError`
  (`worker-configuration.d.ts:10868-10871`), no code field. **Not documented:** that the code is always in the
  message. So the check also matches the documented message text (below).
- The gateway's own rate limit gives "429 Too Many Requests"; its text through the binding is not documented.
  [rate limiting](https://developers.cloudflare.com/ai-gateway/features/rate-limiting/)

**Workflows `NonRetryableError`**

- Thrown inside `step.do`, it "stops step retries, propagating the error to the top level"; a `try/catch` around the
  step lets `run()` go on. [workers API](https://developers.cloudflare.com/workflows/build/workers-api/#nonretryableerror)
- With compatibility date 2026-05-14 or later (`workflows_preserve_non_retryable_error_message`; Stash has
  2026-11-29) its `message` and `name` are kept. #29 saw a class-name prefix in front of step errors
  (`BROWSER_RUN_FAILED` allows it), so a match on the message must not be anchored at the start.
  [compat flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)

**AI Gateway dynamic routing** ([dynamic routing](https://developers.cloudflare.com/ai-gateway/features/routing/dynamic-routing/),
[usage](https://developers.cloudflare.com/ai-gateway/features/routing/dynamic-routing/usage/),
[JSON config](https://developers.cloudflare.com/ai-gateway/features/routing/dynamic-routing/json-configuration/))

- `env.AI.run('dynamic/summary', { messages }, { gateway: { id } })` is documented; routes take the OpenAI
  chat-completions shape and belong to one gateway. A route has model nodes (`provider`, `model`, `timeout`,
  `retries`) with a `success` and an optional `fallback` output.
- **Not confirmed:** Workers AI as a node provider (examples use OpenAI only; one example has an element id
  `node_model_workers_ai`), GA or beta, and the REST path and body to create a route. Routes are saved as a version
  and must be deployed to go live (dashboard: Routing → Create dynamic route → Save → Deploy).
- Test without a Worker: `POST https://api.cloudflare.com/client/v4/accounts/<account_id>/ai/v1/chat/completions`,
  headers `Authorization: Bearer <AI Gateway Run token>`, `cf-aig-gateway-id: stash`, body
  `{"model":"dynamic/summary","messages":[…]}`; the reply headers `cf-aig-model` and `cf-aig-provider` show which node
  answered.

**Types** (read in `worker-configuration.d.ts`)

- `'@cf/ibm-granite/granite-4.0-h-micro'` → `BaseAiTextGeneration`: inputs `AiTextGenerationInput` (`messages?`,
  `max_tokens?`), output with optional `response`.
- `'@cf/google/gemma-4-26b-a4b-it'` → `Base_Ai_Cf_Google_Gemma_4_26B_A4B_It`: inputs based on
  `ChatCompletionsInput` (`messages`, `max_completion_tokens?`), output `ChatCompletionsOutput` (`choices`).
- So two literal calls, one per model, let `AiModelList` check each input object.

## Design

- **Bindings / `wrangler.jsonc`:** none. **Remote resources:** none created by the run.
- **Workflow steps:** names and order unchanged (`summarise`, then `summarise (fallback)` when needed, then
  `mark done`); `SUMMARY_STEP` unchanged (2 retries, 30 s then 60 s).

### Files, per follow-up

1. **Permanent AI errors are not retried (`src/summary.ts`).**
   - `PERMANENT_AI_ERROR`: a regex that matches the codes `3036`, `5028`, `5035` as whole numbers (`\b(?:3036|5028|5035)\b`)
     or the documented texts `daily free allocation`, `was deprecated on`, `requires Workers Paid`. Doc comment names
     each code.
   - `isPermanentAiError(message: string): boolean` (exported, for the tests).
   - `summarise` wraps only the `ai.run` call: on an error whose message matches, it throws
     `new NonRetryableError(message)` (from `cloudflare:workflows`; the message is kept unchanged, so logs still show
     the original code); any other error (3040, 3007, a gateway 429, unknown) is rethrown unchanged, so the step
     retries it as today. `no_ai_gateway` stays a plain Error (unchanged).
   - `src/process-link.ts`: no change in control flow. A `NonRetryableError` from `summarise` ends that step at once;
     the existing catch sets `reason` and `summarise (fallback)` runs, for every error including 3036 (Auto-decision 2).
     For 3036 the fallback then fails at once too (no retries), and `summary_failed` is logged. The doc comment of
     `SUMMARY_STEP` gains one sentence: permanent errors skip the retries.
2. **Fallback through routing (decision + manual trial; no code).** The Workflow step `summarise (fallback)` stays.
   The decision goes to the PROGRESS.md decisions log (line holding `#32` and `dynamic route`); the trial of a
   `dynamic/summary` route on `stash` is a `(manual)` slice for Ahmad, with the commands below. If it works, Ahmad
   opens an issue to replace the step (Auto-decision 1).
3. **Typed model calls (`src/summary.ts`).** `summarise` builds `options = { gateway: { id: gatewayId, metadata: { linkId } } }`
   once and makes one of two literal calls:
   `model === SUMMARY_MODEL ? ai.run(SUMMARY_MODEL, { messages, max_completion_tokens: 1024 }, options)` :
   `ai.run(FALLBACK_MODEL, { messages, max_tokens: 256 }, options)`. No `as never`, no `as any`, no `as unknown as`
   on the inputs. If `ChatMessage[]` is not assignable to one model's `messages` type, `summaryMessages`' return
   type is narrowed or the message type adjusted, still without a cast on the inputs. The result stays `unknown` to
   `responseText`.
4. **`summary_fallback` log is testable (`src/process-link.ts`).** The `log('warn', 'summary_fallback', { linkId, gateway, reason })`
   moves out of the fallback step body to just before `step.do('summarise (fallback)', …)`, so it is written also
   when the step result comes from a mock or the replay cache. On a replay it can repeat, which is harmless (the
   same pattern as `summary_failed` and `objects_not_removed`).
5. **Demo-step test names the gateway (`test/delivery-progress.test.ts` only).** The demo line must also contain
   `` `stash` ``. PROGRESS.md demo step 4 already does; no change there.

### Decisions and the alternative considered (these go to the decisions log)

- **Permanent Workers AI errors (3036, 5028, 5035) are `NonRetryableError` in `summarise` (fu5, #32):** retrying a
  gone model, a Paid-only model or used-up daily neurons only waits 90 s for the same answer. Matched by code or by
  the documented text, since the message format is not guaranteed. The fallback still runs after any error.
  Alternative: a retry-delay function per error (Workflows 2026-07-09), which still spends the attempts.
- **The fallback model stays a second Workflow step, not an AI Gateway dynamic route, until Ahmad has tried a
  `dynamic/summary` route with Workers AI nodes on `stash` (fu5, #32):** the docs still do not confirm Workers AI as
  a route node, and an unattended run cannot test a route before deploy. Alternative: build `dynamic/summary` now
  and call it from one step.

## Tests (written first)

| Acceptance criterion                                              | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Permanent errors are `NonRetryableError`; 429 still retried    | `test/summary.test.ts`: `ai.run` rejects with `new Error('AiGatewayError: 5028: @cf/x was deprecated on 2026-11-05')`, `…5035: Model requires Workers Paid plan`, `…3036: You have used up your daily free allocation of 10,000 neurons` → `summarise` rejects with an instance of `NonRetryableError` (imported from `cloudflare:workflows`) whose `message` equals the original; the same with a message that has only the text and no code (`'InferenceUpstreamError: You have used up your daily free allocation of 10,000 neurons'`). `ai.run` rejecting with `'AiGatewayError: 3040: Capacity temporarily exceeded, please try again'`, `'429 Too Many Requests'` and `'AiGatewayError: 3007: Request timeout'` → rejects with that same error object, not a `NonRetryableError`. `isPermanentAiError`: true for the three codes and texts; false for `3040`, `429`, `13036`, `50280` (whole numbers only) and `''`. The existing "a thrown binding error is rethrown unchanged" case (`test/summary.test.ts` around line 319) uses `'AiGatewayError: 3036: daily neurons used up'`, now a permanent error: the test-writer changes it to `'AiGatewayError: 3040: out of capacity'` and keeps `.rejects.toBe(error)` |
| 1. Fallback still runs for 5028 and 5035                          | `test/process-link.test.ts`: `summarise` mocked with `{ error: new NonRetryableError('AiGatewayError: 5028: @cf/google/gemma-4-26b-a4b-it was deprecated on 2026-11-05') }` and `summariseFallback` with `{ summary: 'Fallback text.' }` → `done`, summary `Fallback text.`; the same for `5035`. A `summary_fallback` line has `reason` containing `5028` (resp. `5035`), `stepResult` of `summarise (fallback)` is `{ summary: 'Fallback text.' }`, and no `summary_failed` line is logged. The existing 3040 case stays; the existing 3036-both case mocks both errors as `NonRetryableError` (as the code now throws them) and otherwise stays                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2. Fallback through routing: decision recorded, trial handed over | `test/delivery-progress.test.ts`: the `## Decisions log` section has a line with `#32` and `dynamic route`; the `## Commands for Ahmad` section has a line with `fu5 (#32)` and `dynamic/summary`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 3. Two typed calls, no `as never`                                 | `test/summary.test.ts`: `src/summary.ts` read as text (`../src/summary.ts?raw`) contains no `as never`, `as any` or `as unknown`, and contains both `ai.run(SUMMARY_MODEL` and `ai.run(FALLBACK_MODEL`. The existing per-model cases (main sends `max_completion_tokens`, fallback `max_tokens`, never both) stay. `npm run check` type-checks the calls (`tsc`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 4. `summary_fallback` carries `reason: 'summary_empty'`           | `test/process-link.test.ts` (with `spyOnConsole` / `allLoggedLines`): `summarise` mocked `{ summary: null }`, `summariseFallback` `{ summary: 'Fallback text.' }` → a `summary_fallback` line with `linkId` = the id, `reason` = `'summary_empty'` and `gateway` = `env.AI_GATEWAY`. When `summarise` returns text, no `summary_fallback` line is logged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 5. Demo step names the gateway `stash`                            | `test/delivery-progress.test.ts`: the demo line with `AI Gateway`, `logs` and `cost` also contains `` `stash` ``                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Check and tests pass                                              | `npm run check` and `npm test -- --run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Slices

- [x] 1. The test-writer writes the tests in the table above. Only `test/` is committed (`test: failing tests for #32`)
      while the new tests fail. Expected red until slices 2 to 5: the `isPermanentAiError` import (also in
      `npm run check`, as #29 noted: typed lint of `test/`), the static `as never` check, the `summary_fallback` log
      case, and the two PROGRESS.md cases. Criterion 5's case passes at once (the demo line already names `stash`);
      that is fine, it guards the line from now on. Do not weaken the tests or the lint config. Existing tests that
      change: `test/summary.test.ts` "rethrows a binding error unchanged" (3036 → 3040, see the table) and the
      `test/process-link.test.ts` 3036-both case (errors as `NonRetryableError`).
- [x] 2. `src/summary.ts`: `PERMANENT_AI_ERROR`, `isPermanentAiError`, the `NonRetryableError` wrap; the two typed
      `ai.run` calls. `test/summary.test.ts` green.
- [x] 3. `src/process-link.ts`: `summary_fallback` logged before the fallback step; `SUMMARY_STEP` doc comment.
      `test/process-link.test.ts` green.
- [x] 4. PROGRESS.md: the two decisions log lines above, a note "fu5 (#32)" under milestone 8, the Commands for
      Ahmad row (copied in the plan stage). `test/delivery-progress.test.ts` green. `npm run check` and
      `npm test -- --run` green.
- [ ] 5. (manual) Ahmad: try a dynamic route on `stash` (commands below). If Workers AI nodes work with a fallback,
      open an issue "Replace `summarise (fallback)` with `dynamic/summary`"; if not, note the result in the decisions
      log line of #32.
- [ ] 6. (manual) Ahmad, after the CI deploy: Workers Logs show `summary_saved` for a newly saved link; if a
      `summary_failed` with 3036, 5028 or 5035 shows, its time from `summarise` to `mark done` is seconds, not
      minutes.

## Commands for Ahmad

No remote command is run by the build: nothing is created; CI deploys after the merge.

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fu5 (#32) | Try an AI Gateway dynamic route `dynamic/summary`: dashboard → AI → AI Gateway → `stash` → Routing → Create dynamic route `summary`: a model node Workers AI `@cf/google/gemma-4-26b-a4b-it` with a `fallback` output to a node `@cf/ibm-granite/granite-4.0-h-micro` → Save → Deploy. Then, with an AI Gateway Run token: `curl -s -D - https://api.cloudflare.com/client/v4/accounts/<account_id>/ai/v1/chat/completions -H "Authorization: Bearer <token>" -H "cf-aig-gateway-id: stash" -H "content-type: application/json" -d '{"model":"dynamic/summary","messages":[{"role":"user","content":"Say hi"}]}'`; the headers `cf-aig-model` / `cf-aig-provider` name the node that answered. If it works, open an issue to replace the `summarise (fallback)` step with it; else note "Workers AI nodes not supported" in the decisions log |
| fu5 (#32) | After the CI deploy: save a link; Workers Logs show `summary_saved`. A `summary_failed` with 3036, 5028 or 5035 ends the link within seconds (no 90 s of retries)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## Risks and open questions

- The code may not always be in the error message (docs: "can come back as"). The text match covers the documented
  messages; an unknown wording is retried as before (no worse than today).
- A message with one of the three numbers in another place (a URL, a token count) would be treated as permanent; the
  whole-number match and these codes being rare in messages keep the risk small, and the fallback still runs.
- 3036 is HTTP 429: a match on "429" must never be added to the permanent list, or a gateway rate limit would stop
  being retried. The tests pin it.
- 3036 is read as account-wide, so the fallback fails at once too; that costs one quick failing call (Auto-decision 2).
- The `summary_fallback` log outside the step can repeat on a replay (harmless).
- The dynamic-route trial may show Workers AI nodes are not supported; then the step stays and PRD 6.7b's "through
  routing" remains met in spirit only (decisions log of #5).

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Criterion 2 ("needs a product decision"): keep the `summarise (fallback)` Workflow step; the dynamic-route trial
   is a manual slice for Ahmad, not done by the run, and not BLOCKED.** Why: the docs still do not confirm Workers AI
   as a dynamic-route node, the route's REST API is not documented, and the run cannot test a route (no token, no
   deploy, `curl` only to localhost). Keeping today's behaviour can be undone, changes no PRD text and no scope; the
   replacement, if the trial works, becomes its own issue. Alternative: stop with BLOCKED until Ahmad decides, or
   build `dynamic/summary` blind (a route that does not work would empty every summary). The pull request says
   plainly that "if it works, replaces the step" is not done and waits on manual slice 5.
2. **The fallback still runs after 3036 (daily neurons used up)**, as after every other error. Why: simplest, no
   special branch; with `NonRetryableError` the fallback fails at once, so the cost is one quick call. Alternative:
   skip the fallback on 3036 and log `summary_failed` directly.
3. **Permanent errors are matched by code or by documented text, and the original message is kept.** Why: the docs
   do not guarantee the code in the message; keeping the message keeps logs and the `reason` field readable.
   Alternative: wrap as `ai_permanent_<code>: …`.
4. **The `summary_fallback` log moves out of the step body** so the test can see it with the step mocked. Why: a
   mocked or cached step does not run its body. Alternative: an un-mocked fallback step with a fake `AI` binding in
   the Workflow test, which the test env does not support (the `AI` binding is the real one, `remoteBindings: false`).
5. **Build: the two typed calls live in a small helper `runModel`**, which `summarise` wraps in one `try/catch` for
   the `NonRetryableError`. Why: keeps the catch around the model call only, as the design asks, and both literal
   calls (`ai.run(SUMMARY_MODEL`, `ai.run(FALLBACK_MODEL`) type-check without a cast. Alternative: the ternary inline
   in `summarise`.
6. **Build: the decisions log line of #32 names `dynamic route` and `#32` on the same line** (the test reads lines),
   so the wording is "not an AI Gateway dynamic route (fu5, #32), until Ahmad has tried…". No change in meaning.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: **PLAN NEEDS CHANGES**

Must fix:

1. Criterion 1 test row is wrong about the existing case: `test/summary.test.ts:319-326` ("rethrows a binding error
   unchanged") uses `'AiGatewayError: 3036: daily neurons used up'`, a permanent error, and asserts
   `.rejects.toBe(error)`. After slice 2 it fails, and slice 1 forbids weakening tests. Tell the test-writer to change
   that case to a non-permanent error (e.g. `'AiGatewayError: 3040: Capacity temporarily exceeded'`) and keep the
   3036 assertion only in the new `NonRetryableError` cases; list it under slice 1's expected changes.

Checked and fine:

- Every criterion has design, a concrete test and a slice; tests run offline (mocked `ai.run`, `introspectWorkflow`
  step mocks, `?raw` reads as in `delivery-progress.test.ts`); failure paths (3040, gateway 429, 3007, code-only
  and text-only matches, `13036`/`50280`) are covered. No bindings, no remote command run by Claude.
- Workflows rules: `NonRetryableError` thrown inside `step.do` and caught in `run()`; step names unchanged; the
  log moved outside the step can repeat on replay (harmless, stated).
- Auto-decision 1 is acceptable under CLAUDE.md "Automated runs": the run does not take the product decision
  (replace or keep); it keeps today's behaviour (undoable, no PRD or scope text change) and hands the trial and the
  decision to Ahmad as a `(manual)` slice, which is the documented route for work that needs Ahmad. The issue's
  literal "stop with BLOCKED" targets a run that would decide; this one defers.

Suggestions:

- The pull request should state plainly that criterion 2's "replace the step if it works" is not done and waits on
  manual slice 5, so closing #32 does not hide it.
- In the process-link 5028/5035 cases, also assert no `summary_failed` line and that `summarise (fallback)` ran.
- Optionally switch the existing process-link "3036 both" case mocks to `NonRetryableError` to mirror real behaviour.

Applied: must-fix 1 (test row and slice 1 name the changed case) and all three suggestions (Auto-decision 1, the
5028/5035 test row, the 3036-both case).

### Second pass (plan-reviewer, 2026-12-21)

Verdict: **PLAN OK**

- Must-fix 1 done: the criterion 1 row and slice 1 tell the test-writer to change the existing
  `test/summary.test.ts` "rethrows a binding error unchanged" case from 3036 to 3040, keeping `.rejects.toBe(error)`.
- Suggestions done: Auto-decision 1 says the pull request names the replacement as open (manual slice 5); the
  5028/5035 Workflow cases check the `summarise (fallback)` step result (the `stepResult` helper exists) and that no
  `summary_failed` line is logged; the 3036-both case uses `NonRetryableError` mocks.
- Auto-decision 1 remains acceptable (see first pass). No new must-fix items.
