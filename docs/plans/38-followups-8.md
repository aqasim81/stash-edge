# Plan: [fu8] Follow-ups from #8 (#38)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/38-followups-8
Spec: PRD.md sections 6.3 (live status), 6.6 (Ask your stash, Guardrails), 6.7b (AI Gateway policy); plan
`docs/plans/8-stash-agent.md` (Risks, Auto-decisions, Follow-ups); pull request #37.

## Goal

Six follow-ups found by the run of #8. After this issue: the preview live-feed limit is documented; a question still
waiting in ai-chat's queue cannot be overwritten from another tab; only real Guardrails block messages count as
blocks; the chat history sent to the model never holds a refused turn or two assistant messages in a row and keeps up
to 6 real messages; the page's "one question at a time" check lives in `public/chat-view.js` with tests; and the
Guardrails P1 decision waits for Ahmad's check of the production logs.

## Docs brief

From the docs-researcher, 2026-12-21, and the installed SDK sources (`@cloudflare/ai-chat` 0.13.0, `agents` 0.37.1).

**AI Gateway Guardrails** ([set up](https://developers.cloudflare.com/ai-gateway/features/guardrails/set-up-guardrail/#error-handling-and-blocked-requests),
[Workers AI errors](https://developers.cloudflare.com/workers-ai/platform/errors/),
[supported model types](https://developers.cloudflare.com/ai-gateway/features/guardrails/supported-model-types/),
[usage considerations](https://developers.cloudflare.com/ai-gateway/features/guardrails/usage-considerations/))

- A blocked prompt: code `2016`, message `Prompt blocked due to security configurations`; a blocked response: `2017`,
  `Response blocked due to security configurations` (exact capitalisation). Through the binding the error reads
  `AiGatewayError: <CODE>: <MESSAGE>`; no page prints the full 2016/2017 string, so the match does not require the
  prefix (a Workflow step can also add `NonRetryableError: ` in front).
- FLAG "marks a match for review without blocking it": the call succeeds; the flag shows only in AI Gateway Logs. Not
  documented: any flag in the binding's return value. If the evaluation itself fails, FLAG lets the request through,
  BLOCK blocks it.
- Guardrails are set per gateway; no per-request header exists. Embedding calls are checked too (prompt only, so 2016
  is possible, 2017 never).

**Workers Previews and Durable Objects** ([previews resources](https://developers.cloudflare.com/workers/previews/resources/),
[previews configuration](https://developers.cloudflare.com/workers/previews/configuration/))

- Each preview gets its own Durable Object namespace for a class of the same Worker. No binding, `script_name`,
  service binding or id lets another Worker reach a preview's namespace; a service binding "cannot target another
  Worker's Preview". Previews cannot consume queues. A Workflow binding in `previews` binds to the existing deployed
  Workflow and runs its code and bindings ("per-Preview Workflow provisioning" is not available yet).
- So the staging Workflow, which processes links saved on a preview, can only notify staging's own `StashAgent`. The
  only way in from outside is the preview's public URL (not a documented pattern for this).

**`@cloudflare/ai-chat` 0.13.0** (installed sources, `node_modules/@cloudflare/ai-chat/dist/index.js` and `.d.ts`)

- `protected _queuedMessageIds(): Set<string>`: "the ids of the messages the chat's waiting turns hold: questions not
  stored yet, which a turn stores when it starts" (only turns with status `pending`). A running turn's question is
  already in `this.messages`. A subclass may call it. The SDK itself uses it to refuse queued ids in a `messages`
  frame from a tab (`_messagesFromTab`).
- `isConnectionReadonly` / `setConnectionReadonly` (agents 0.37.1) exist, but a read-only socket could not ask at all;
  not used.

## Design

No remote resource, no binding, no migration, no change to PRD.md. Files changed: `src/summary.ts`, `src/chat.ts`,
`src/agent.ts`, `public/chat-view.js`, `public/app.js`, `PROGRESS.md`. Tests: `test/summary.test.ts`,
`test/chat.test.ts`, `test/agent.test.ts`, `test/live-view.test.ts`, `test/delivery-progress.test.ts`.

### 1. Preview live feed (criterion 1): documented, no code change

- The docs give no way for the staging Workflow to reach a preview's `StashAgent` (Docs brief). Carrying "the agent to
  notify" in the queue message would need an HTTP callback from staging to the preview's public URL: a new public
  write endpoint on every Worker, guarded only by a shared secret, for a preview-only convenience. Not done
  (Auto-decision 1).
- PROGRESS.md documents the limit: in the "10+14. StashAgent" section a `fu8 (#38)` paragraph ("On a pull request
  preview the live feed shows only `queued`: the staging Workflow notifies staging's own `StashAgent`, never the
  preview's (Workers Previews cannot be reached from another Worker). Reload the page to see `processing`, `done` or
  `failed`. Production and staging are not affected.") and a decisions log line with `#38` and `preview`. The PROGRESS
  row of milestone 13 (#3) that says "save a link there, it reaches `done`" stays true (after a reload); the fu8 Commands
  row says so.

### 2. Queued question ids are refused (criterion 2)

- `src/agent.ts`, the constructor's wrapped `onMessage`: the ids a new question may not reuse are the stored ids **and**
  `this._queuedMessageIds()`: `const knownIds = new Set([...this.messages.map((m) => m.id), ...this._queuedMessageIds()])`,
  passed to `isQuestionFrame` (the parameter is renamed `knownIds`; the doc comments say "stored or queued"). A frame
  with such an id gets `chat_error` `refused` and `chat_frame_refused`, as a stored id does today.
- Read at the moment the frame arrives, so the check sees the queue as it is then. Two frames with the same new id that
  arrive before the first is accepted cannot happen: the Durable Object handles one message at a time and the SDK's
  `chatDispatch` registers the turn before `onMessage` returns (if the test shows otherwise, Risks).

### 3. Tighter Guardrails match (criterion 3)

- `src/summary.ts`: `GUARDRAILS_BLOCK = /\b(2016|2017): (?:Prompt|Response) blocked\b/` (case-sensitive, the
  documented text; no `AiGatewayError` prefix required, see Docs brief). The doc comment quotes both documented
  messages. `guardrailsCode`, `isBlockedByGuardrails` and every caller stay as they are.
- Effect: a Vectorize or D1 error during chat retrieval whose text holds "2016" and later "blocked" is no longer read
  as a block (`chat_failed`, "Chat is not available right now."), and the Workflow no longer treats such text as a
  permanent error.

### 4. Chat history: no refused turns, up to 6 real messages (criterion 4)

- `src/chat.ts`:
  - `REFUSALS`: the replies that never answered a question: `REPLY.tooLong`, `REPLY.tooMany`, `REPLY.blocked`,
    `REPLY.unavailable`, `REPLY.noQuestion` (not `nothingFound` and `noAnswer`, which are real replies to a real
    question).
  - `historyMessages(history)` (new, replaces the filter/slice/map/filter chain in `chatPrompt`): walks the earlier
    messages in order, keeping only `user` and `assistant`:
    - a user question that is empty or longer than `MAX_QUESTION_CHARS` is left out, and so is the assistant reply
      that follows it (its refusal);
    - an assistant reply whose text is one of `REFUSALS` is left out, and so is the user question just before it
      (when that question was kept);
    - an assistant reply that is empty after `historyText` is left out;
    - an assistant reply that would follow another kept assistant reply is left out (no two in a row);
    - then the last `HISTORY_MESSAGES` (6) of what is kept, so the cut runs after the filtering.
  - `historyText` stays (citations and `Links used:` removed); it no longer needs the over-long check, which moves
    into `historyMessages`.
- Leaving out a blocked turn goes beyond the criterion's over-long case (Auto-decision 2): Guardrails check the whole
  prompt, so a blocked question kept in the history would get the next questions blocked too.

### 5. The page's question check in `public/chat-view.js` (criterion 5)

- `public/chat-view.js`: `checkQuestion(text, { connected, pending })` → `{ ok: true, text }` (trimmed) or
  `{ ok: false, message }`: empty or only spaces → `message: null` (nothing shown, as today); not connected →
  "Not connected. Try again in a moment."; a reply pending → "Wait for the answer, then ask again.". Order as in
  `app.js` today: empty, then connected, then pending. No DOM.
- `public/app.js` `askQuestion`: `const check = checkQuestion($('question').value, { connected: socket?.readyState === WebSocket.OPEN, pending: pendingReply !== null })`;
  when `!check.ok`, shows `check.message` (if any) as an `error` line and returns; else sends `check.text` as today.

### 6. Guardrails P1 on `stash`: BLOCK or FLAG (criterion 6): Ahmad's check first

- The criterion is conditional on #8's manual slice 9 ("if slice 9 shows many blocked summaries or titles"), which
  has not been done, and it needs a product decision (PRD 6.7b). No code change in this issue: with FLAG the call
  succeeds and the code's normal path runs; a chat-only gateway would change PRD 6.7b ("One gateway") and is not taken
  here (Auto-decision 3).
- A manual slice: Ahmad checks AI Gateway `stash` Logs after Guardrails are on; if many summaries or embeddings are
  blocked by P1, he sets P1 to FLAG on `stash` (dashboard), and records the choice in the decisions log. A chat-only
  gateway is a new issue with a PRD change.

### Decisions and the alternative considered (these go to the decisions log)

- **Preview live feed stays `queued`-only, documented** (fu8, #38): previews cannot be reached from another Worker.
  Alternatives: an HTTP callback from staging to the preview URL (a new public endpoint with a secret); the page polls
  `/api/links` while a link is `queued` or `processing` (extra D1 reads in production too).
- **Queued question ids are refused like stored ones, through the SDK's `_queuedMessageIds()`** (fu8, #38).
  Alternative: read-only sockets (a read-only tab could not ask at all).
- **Guardrails match only the documented `2016|2017: Prompt|Response blocked`** (fu8, #38). Alternative: also require
  the `AiGatewayError:` prefix (no page prints the full string, and a step prefix may come first).
- **A refused chat turn (over-long, too many, blocked, unavailable) is left out of the history with its question**
  (fu8, #38). Alternative: drop only over-long questions and their replies (a blocked question would keep blocking).
- **P1 stays BLOCK on `stash` until Ahmad's log check** (fu8, #38). Alternatives: FLAG now; a chat-only gateway
  (changes PRD 6.7b).

## Tests (written first)

All offline in the Workers pool; AI, Vectorize and the limiter are fakes (as in #8's tests). The fetch spy still fails
any outside call.

| Acceptance criterion                                               | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Preview live feed limit documented                              | `test/delivery-progress.test.ts`: the decisions log has a line with `#38` and `preview`; the 10+14 section has a `fu8 (#38)` paragraph naming `queued` and `preview`; Commands for Ahmad has a `fu8 (#38)` row naming `P1` and one naming `preview`. (No routing code changes, so no routing test.)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2. Queued ids refused                                              | `test/agent.test.ts`: with `_queuedMessageIds` returning a set holding id `Q` (patched on the instance through `runInDurableObject`, cast to a narrow `{ _queuedMessageIds(): Set<string> }` type, never `any`, so a rename in the SDK breaks type-checking; then a socket opened to the same instance), a chat request frame with user message id `Q` gets `{ type: 'chat_error', error: 'refused' }`, `chat_frame_refused` is logged, no message with id `Q` is stored and no answer runs; a frame with a new id still gets an answer. End to end if the pool allows: socket 1 asks A with a fake answer call that waits on a promise the test controls, then B (queued); socket 2 sends a frame with B's id and other text → `refused`; after the test releases the answer, both turns finish and the stored B has the original text. Existing cases (stored id refused, new id answered) stay |
| 3. Only gateway block messages match                               | `test/summary.test.ts`: `guardrailsCode` gives 2016 / 2017 for the documented messages with and without `AiGatewayError: ` and with `NonRetryableError: AiGatewayError: ` in front; `null` for `D1_ERROR: 2016 rows blocked by constraint`, `VECTOR_QUERY_ERROR (code = 2016): request blocked`, `2016 requests were blocked`, `2016: prompt blocked` (lower case), `20160: Prompt blocked`, and the existing non-matches. `test/chat.test.ts`: a retrieval (Vectorize `query`) error `VECTOR_QUERY_ERROR (code = 2016): request blocked` → "Chat is not available right now.", `chat_failed` logged with `stage: 'retrieve'`, no `chat_blocked`; the existing 2016/2017 block cases stay                                                                                                                                                                                                         |
| 4. A left-out question drops its refusal; up to 6 real messages    | `test/chat.test.ts` (`chatPrompt`): history `u1, a1, uLong (501 chars), aTooLong, u2, a2` → earlier messages `u1, a1, u2, a2`, no two assistant messages in a row; a blocked turn (`u`, "I can't help with that question.") and a `tooMany` and an `unavailable` turn are left out with their questions; a "I found nothing in your stash about that." turn is kept; 4 real turns (8 messages) followed by a refused over-long turn → exactly the last 6 real messages (before the fix: 4 or 5); an empty assistant reply is left out; two assistant replies in a row in the stored history → only the first is kept; no earlier message is ever a refusal text or longer than `MAX_QUESTION_CHARS`. Existing `historyText` cases (citations and `Links used:` removed) stay                                                                                                                      |
| 5. Client "one question at a time" check in `chat-view.js`, tested | `test/live-view.test.ts`: `checkQuestion('  hi  ', { connected: true, pending: false })` → `{ ok: true, text: 'hi' }`; `''` and `'   '` → `{ ok: false, message: null }` (also when not connected); not connected → "Not connected. Try again in a moment."; pending → "Wait for the answer, then ask again."; not connected and pending → the "Not connected" message. `public/app.js` (raw text) imports `checkQuestion` from `./chat-view.js` and calls it in `askQuestion`, and no longer contains the two message strings itself                                                                                                                                                                                                                                                                                                                                                             |
| 6. P1 BLOCK or FLAG: product decision                              | No code change, so no test (Design 6, Auto-decision 3); the manual slice records the result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Slices

- [x] 1. `GUARDRAILS_BLOCK` tightened in `src/summary.ts`; `test/summary.test.ts` and the retrieval case of
      `test/chat.test.ts` green; `test/process-link.test.ts` and `test/search-index.test.ts` still green.
- [x] 2. `REFUSALS` and `historyMessages` in `src/chat.ts`; the history cases of `test/chat.test.ts` green.
- [x] 3. Queued ids refused in `src/agent.ts`; `test/agent.test.ts` green.
- [x] 4. `checkQuestion` in `public/chat-view.js`, used by `public/app.js`; `test/live-view.test.ts` green.
- [x] 5. PROGRESS.md: the fu8 paragraph in "10+14. StashAgent", decisions log lines (Design), the Commands for Ahmad
      rows; `test/delivery-progress.test.ts` green. `npm run check` and `npm test -- --run` green.
- [ ] 6. (manual) After Guardrails are on `stash` (#8's Commands for Ahmad): check AI Gateway → `stash` → Logs for
      P1 blocks of summaries and embeddings; if many, set P1 to FLAG on `stash` and note it in the decisions log
      (Commands for Ahmad).
- [ ] 7. (manual) After the CI deploy: two tabs, a question asked twice quickly in one tab; and a preview check
      (Commands for Ahmad).

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Done |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| fu8 (#38) | No remote resource to create (no binding, no migration; CI deploys the code)                                                                                                                                                                                                                                                                                                                                                                                                           |      |
| fu8 (#38) | **P1 decision** (after Guardrails are on `stash`, #8's rows): a day later, AI Gateway → `stash` → Logs, filter on Guardrails: count summary and embedding calls (metadata `linkId`) blocked by P1 (prompt injection). If more than a few real pages are blocked, dashboard → AI → AI Gateway → `stash` → Guardrails → Prompts → P1 → Flag (keep S1–S14 Block); add a decisions log line "P1 FLAG on `stash` (#38)". A chat-only gateway needs a PRD 6.7b change: open an issue instead |      |
| fu8 (#38) | On a pull request preview, the live feed shows only `queued`; reload the page to see `processing`, `done` or `failed` (documented limit). After the CI deploy on the live URL: ask a question and, before the answer arrives, try to ask again: "Wait for the answer, then ask again."; a question longer than 500 characters gets "Ask in at most 500 characters." and the next question is answered normally                                                                         |      |

## Risks and open questions

- **`_queuedMessageIds` is a protected, underscore SDK method:** a minor SDK update could rename it. The test that
  patches it and the end-to-end test both fail then, so an upgrade cannot drop the check silently.
- **The end-to-end queued test may be flaky** if the pool runs the two turns without the controlled wait; the patched
  case alone covers the criterion then (the build notes it).
- **The tighter match misses a reworded block:** if the gateway changes the wording or capitalisation, a block becomes
  a transient error: summaries retry and fall back, embeds fail the link after retries, chat says "Chat is not
  available right now.". The documented text is the contract; a test pins it.
- **Refusal replies are matched by their exact text:** changing a `REPLY` text later leaves older stored refusals in
  the history until they age out of the 50 kept messages (harmless: an extra assistant line).
- **Preview limit stays:** a reviewer trying a preview sees `queued` until a reload.
- **Two quick frames with the same new id:** the SDK's wrapper awaits `chatDispatch` before the turn is registered,
  and a Durable Object can take the next frame while that call waits on something other than storage. The build
  checks it (two frames with one new id sent back to back on two sockets: at most one is answered and stored); if
  both get through, the build records it here as a known gap and in the pull request's Follow-ups.
- **Two user messages in a row:** `historyMessages` can keep a question that never got a reply (a turn that failed or
  was cut off); with the current question the prompt then has two user messages in a row. The model handles that;
  not fixed here (the criterion is about assistant messages).
- **The issue says "stop with BLOCKED" for a product decision** (criterion 6); the run follows CLAUDE.md's narrower
  rule (Auto-decision 3). The pull request says plainly that criterion 6 waits for Ahmad's log check.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Criterion 1: document the preview limit; no routing change.** Why: the docs give no way for one Worker to reach a
   preview's Durable Objects, and previews cannot run their own Workflow; the only route is an HTTP callback to the
   preview's public URL, a new public endpoint on every Worker for a preview-only gap. The criterion allows "or the
   limit is documented in PROGRESS.md". Alternatives: an HTTP callback with a shared secret; client polling of
   `/api/links` while links are pending.
2. **Criterion 4: also leave out turns refused as too many, blocked or unavailable (with their question), not only
   over-long ones.** Why: Guardrails check the whole prompt, so a blocked question kept in the history would block the
   next questions; a refusal is no information for the model. Alternative: only the over-long case the criterion
   names.
3. **Criterion 6: no change now; P1 stays BLOCK on `stash` until Ahmad's log check (manual slice 6), not BLOCKED.**
   Why: the criterion is conditional on #8's manual check, which has not happened; FLAG is a reversible dashboard
   setting that needs no code; a chat-only gateway would change PRD 6.7b ("One gateway"), so it is left as a new issue
   if Ahmad wants it. Alternatives: set FLAG now (weaker prompt-injection check on chat too); stop with BLOCKED.
4. **Criterion 2: `_queuedMessageIds()`, not read-only connections.** Why: it is the SDK's own way (it uses it for
   `messages` frames) and keeps every tab able to ask. Alternative: read-only sockets.
5. **Criterion 3: case-sensitive match, no `AiGatewayError:` prefix required.** Why: the docs give the exact message
   capitalisation but never print the full binding string, and a Workflow step may put `NonRetryableError: ` first.
   Alternative: case-insensitive, or the prefix required.

## Build notes

- Build session 1 (2026-12-21): slices 1–5 done; 843 tests and `npm run check` green. Slices 6 and 7 are manual.
- Risk "two quick frames with the same new id": checked by a test in `test/agent.test.ts` (two sockets, one new id,
  back to back): at most one is answered and stored. No gap found, so no follow-up.
- Risk "end-to-end queued test flaky": the end-to-end case (A held, B queued, tab 2 reuses B's id → `refused`, B keeps
  its text) runs reliably in the Workers pool and is kept alongside the patched `_queuedMessageIds` case.
- `historyMessages`: a refusal drops the question just before it only when that question was kept and came right
  before it; empty questions count as refused (as `answerChat` replies `noQuestion` to them).

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

Must fix: none.

Checks: every criterion has a design section, a test row and a slice; criterion 1 by documentation (allowed by the
issue); criterion 6 as a manual slice plus Auto-decision 3 (reversible dashboard setting; a chat-only gateway would
change PRD 6.7b), not BLOCKED. No PRD change. `_queuedMessageIds()` exists (ai-chat `index.js` line 1499, `protected`
in the `.d.ts`), returns only pending turns, which is correct since a started turn's question is already stored; the
SDK uses it the same way in `_messagesFromTab`. The new Guardrails pattern still matches every existing test string;
the `20160` non-matches hold. `pending: pendingReply !== null` is correct. No new binding, step or logged secret or
question text; no remote command. Tests offline with fakes; slices small, manual ones marked.

Suggestions:

1. Two quick frames with the same new id may both pass while `chatDispatch` awaits; say in Risks that the build checks
   it, or record it as a known gap.
2. `historyMessages` can keep a user question with no reply, giving two user messages in a row with the current
   question; drop it or name it in Risks.
3. Add a `test/delivery-progress.test.ts` check for the `fu8 (#38)` Commands for Ahmad rows.
4. The pull request should say plainly that criterion 6 waits for Ahmad's log check (the issue says "stop with
   BLOCKED").
5. Patch `_queuedMessageIds` in the test through a narrow cast, not `any`, so an SDK rename breaks type-checking.

Changes after the review (Claude, wording only): all five taken: 1, 2 and 4 as Risks (the build checks 1 with a test
case); 3 and 5 in the test rows.

### Ship review (2026-12-21)

- Simplify: no changes; the diff was already minimal. `npm run check` and 843 tests green.
- Reviewer subagent: READY TO COMMIT, no must-fix. Suggestions left as they are (already in Risks): a kept question
  whose reply is dropped can give two user messages in a row; `REFUSALS` match by exact `REPLY` text. AI_NOTES.md
  has a line for #8's loose Guardrails match and its slice-then-filter history.
