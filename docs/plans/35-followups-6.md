# Plan: [fu6] Follow-ups from #6 (#35)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/35-followups-6
Spec: PRD.md sections 3 (U7), 6.2 steps 5 and 6, 6.4, 7 (`done` includes the search index), 8 (Rate Limiting row),
10 (`GET /api/search`), 11 (Cost, Reliability); plan `docs/plans/6-vectorize-search.md` (Risks, Auto-decisions 2 and
16, Follow-ups); pull request #34.

## Goal

Seven small fixes found by the run of #6, each with a test: uncached searches are rate limited per IP; the decision on
a failed `embed` / `index` is recorded (the link stays `failed`, PRD 7); `POST /api/reindex` embeds `done` links that
have no vector; a failed or re-saved link's vector is removed and search over-fetches so orphans don't shrink results;
the embedding text is cut by a token-safe budget; the search embed and Vectorize query time out after 10 s (503); and
`no_ai_gateway` is a `NonRetryableError` in `summarise` and `embed`.

## Docs brief

From the docs-researcher, 2026-12-21, and the generated `worker-configuration.d.ts`.

**Rate Limiting binding** ([rate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/))

- `ratelimits: [{ name, namespace_id, simple: { limit, period } }]`; `await env.X.limit({ key })` → `{ success }`.
  `period` is only `10` or `60`. `namespace_id` is a positive integer chosen by us (a string), unique in the account;
  nothing is created remotely. Two bindings with different ids in one Worker are fine; bindings that share an id
  share counters.
- Approximate: counted per Cloudflare location, eventually consistent; a refused call does not add to the count. The
  docs name only a bad `delta` as a reason for `limit()` to throw.
- Local dev and the Vitest pool simulate it ([vitest](https://developers.cloudflare.com/workers/testing/vitest-integration/)).
  Previews support `ratelimits`; use a different `namespace_id` from production
  ([previews resources](https://developers.cloudflare.com/workers/previews/resources/)).

**Vectorize V2** ([client API](https://developers.cloudflare.com/vectorize/reference/client-api/),
[limits](https://developers.cloudflare.com/vectorize/platform/limits/),
[pricing](https://developers.cloudflare.com/vectorize/platform/pricing/))

- `getByIds(ids): Promise<VectorizeVector[]>` (only the vectors that exist); `deleteByIds(ids)` → a mutation id (V2
  `{ mutationId }`, V1 types `{ ids, count }`). No per-call id limit is documented; the plan uses chunks of 20.
- Writes (upsert, delete) are asynchronous and "typically take a few seconds"; no visibility guarantee for `getByIds`
  or `query`. Deleting an id that does not exist: **not documented** (assumed harmless; a failure is only logged).
- `topK` at most 100 with `returnValues: false` and `returnMetadata: 'none'`. Billing: queried dimensions =
  (queried vectors + stored vectors) × dimensions; `topK` is not part of the formula.

**Workers AI `@cf/baai/bge-base-en-v1.5`** ([model](https://developers.cloudflare.com/workers-ai/models/bge-base-en-v1.5/))

- "Maximum Input Tokens 512". **Not documented** whether longer input is cut silently or rejected, nor an error code;
  there is no truncation option (only `pooling`). The docs-researcher's advice: cut the text to a safe size ourselves.
- `env.AI.run` documents no `AbortSignal` or timeout option
  ([bindings](https://developers.cloudflare.com/workers-ai/configuration/bindings/)); a `Promise.race` timeout stops
  waiting, nothing cancels the call.

**Workflows `NonRetryableError`** ([Workers API](https://developers.cloudflare.com/workflows/build/workers-api/#nonretryableerror))

- Thrown in `step.do()`, it stops the step's retries; imported from `cloudflare:workflows` (already used by `embed`,
  which `searchLinks` calls from the fetch handler). Message and name are kept since 2026-05-14.

**Vitest pool fake timers** ([known issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/))

- Fake timers do not reach the KV, R2 and cache simulators, SQLite `CURRENT_TIMESTAMP` or DO alarms; JS `setTimeout`
  is not listed, so `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync` should work for the timeout tests. If not, the
  tests pass a short `timeoutMs`.

## Design

No remote resource is created: a rate limiter's `namespace_id` is a number chosen in the config (see Docs brief), and
the Vectorize index, KV namespaces and gateways of #5 and #6 already exist. No migration, no change to PRD.md.

### 1. Rate limit on uncached searches (criterion 1)

- Binding: `"ratelimits"` gains `{ "name": "SEARCH_LIMITER", "namespace_id": "1003", "simple": { "limit": 10, "period": 60 } }`
  at the top level and in `env.production` (exact copy), and `namespace_id` `"1004"` in `env.staging` and
  `env.staging.previews` (staging's own counters, like `SAVE_LIMITER` 1001/1002). Then `npx wrangler types`.
- `src/search.ts`: `handleSearch` checks the limiter **only on a cache miss**, after the KV read and before
  `searchLinks`: `allowSearch(limiter, ip)` calls `limit({ key: ip ?? 'unknown' })` (IP from `cf-connecting-ip`, as
  `addLink` does). Refused: 429 `{ error: 'too_many_requests' }` (the same code as a refused save), log
  `search_rate_limited` (no IP, no query). A limiter that throws is logged (`search_limiter_failed`) and the search
  goes on (fail open: the limiter is a guard, not part of the answer). A cached answer is never limited. The k6 read
  test of PRD 6.10 (issue 18) is only partly covered by that: answers without results are never cached, and many
  virtual users miss at once while the cache is still empty, so k6 will see 429s unless the script warms the cache
  first and uses queries that return results (Risks; a note for issue 18 in PROGRESS.md).
- `public/search-view.js`: `readSearch` maps `too_many_requests` to "Too many searches. Wait a minute and try again.".
- 10 a minute per IP leaves at least 20 of the gateway's 30 a minute for new links, and makes using up KV's 1,000 daily
  writes from one IP take 100 minutes instead of seconds (see Risks: a per-minute limiter cannot cap a day).
- A third limiter `REINDEX_LIMITER` for `POST /api/reindex` (below): `simple: { limit: 1, period: 60 }`, key
  `<ip>`, `namespace_id` `"1005"` at the top level and in production, `"1006"` in staging and previews. One call a
  minute × 10 links = at most 10 embeddings a minute per IP, so re-indexing also leaves 20 of the gateway's 30.

### 2. A failed `embed` or `index` (criterion 2: decision)

- The link stays `failed` and its R2 objects are removed, as today. PRD 7 defines `done` as "title, summary, screenshot
  and search index are ready"; ending `done` without a vector would change PRD 7, so the run does not take it
  (Auto-decision 2). With the token-safe budget (criterion 5) and permanent errors not retried, the common causes are
  gone; a re-save queues the link again.
- No code change. The existing tests (`embed` / `index` failing for good: `failed`, objects removed) stay and prove it.

### 3. Re-index `done` links without a vector (criterion 3)

- `src/reindex.ts` (new):
  - `REINDEX_BATCH = 10` (links embedded per call; one call stays well under the gateway's 30 a minute).
  - `GET_BY_IDS_CHUNK = 20` (no per-call limit is documented; 20 is a safe size).
  - `missingVectorIds(index, ids)`: `getByIds` in chunks; returns the ids with no vector, in input order.
  - `reindexText(bucket, row)`: `embeddingText(row.title, row.summary, excerpt)`, where `excerpt` is the start of
    `pages/<id>.md` from R2 (a ranged `get` of `MAX_EMBED_CHARS` bytes, decoded with a streaming `TextDecoder` and a
    broken last character dropped) only when `summary` is `null`, else `''`; a missing object gives the URL.
  - `reindexLinks(env)`: reads `SELECT id, url, title, summary FROM links WHERE status = 'done' ORDER BY created_at`
    (bound parameters; no user input), finds the missing ids, and for the first `REINDEX_BATCH` of them embeds
    (`embed`, metadata `{ linkId, kind: 'reindex' }`) and upserts (`indexLink`) one by one. **A link whose embed or
    upsert throws is logged (`reindex_link_failed`, `linkId`, error message), counted as `failed`, and the loop goes
    on**, so one bad link never stops the others. Returns `{ checked, reindexed, failed, remaining }`
    (`remaining` = missing − reindexed, so it includes the failed ones). Logs `reindex` with the counts.
- `src/index.ts`: route `POST /api/reindex` → `handleReindex` (in `src/reindex.ts`): `REINDEX_LIMITER` (key `<ip>`,
  `unknown` without `cf-connecting-ip`, as search; 429
  `too_many_requests`), then `reindexLinks`; 200 with the counts. The D1 read or a `getByIds` call throwing → 503
  `{ error: 'reindex_unavailable' }` and log `reindex_failed` (message only). Safe to repeat: a link that has a vector
  is skipped, so once everything is indexed a call costs only reads. When `remaining` stays equal to `failed`, the
  log names the links that never embed (Ahmad can re-save or ignore them).
- Ahmad calls it after the deploy until `remaining` is 0 (Commands for Ahmad). A vector is visible a few seconds after
  `upsert`, so a second call right after the first may embed the same links again (harmless: `upsert`).

### 4. Orphan vectors (criterion 4)

- `src/search-index.ts`: `removeVector(index, linkId)`: one `deleteByIds([linkId])`; returns `{ removed: linkId }`;
  logs `vector_removed` (`linkId`, `mutationId`).
- `src/process-link.ts`: a local `indexed` flag is set when the `index` step returns (on replay the cached result sets
  it again). `markFailed` takes it; in the same `finally` as `remove objects` (so it also runs when `mark failed`
  throws), after `remove objects` and in its own `try`, when `indexed`, a step `remove vector` (`REMOVE_STEP` config,
  one outside service) calls `removeVector`; a failure after its retries is only logged (`vector_not_removed`), like
  `objects_not_removed`. This covers `mark done` failing for good after `index`.
- `src/index.ts`: `requeueFailedLink` reads the old id first (`SELECT id FROM links WHERE url = ? AND status = 'failed'`),
  then updates as today; when the update changed a row, `ctx.waitUntil(removeOldVector(env.SEARCH_INDEX, oldId))`,
  which catches and logs `vector_not_removed`. The save answer is not slowed. `fetch` passes `ctx` to `addLink`.
- `src/search.ts`: `QUERY_TOP_K = 20`; `searchLinks` asks Vectorize for `topK: QUERY_TOP_K`, filters by the `done` rows
  and cuts to `TOP_K` (5) after the filter, best first. The D1 query binds up to 20 ids.

### 5. Token-safe embedding text (criterion 5)

- The docs do not say whether input over 512 tokens errors or is cut silently, and the run cannot call Workers AI to
  find out. The plan caps in any case, because a link must not end `failed` at `embed` for a long input, and a silent
  cut is harmless when the text already fits (Auto-decision 5). Ahmad's manual check records the real behaviour.
- `src/search-index.ts`: `MAX_EMBED_TOKENS = 500` (the model reads 512, minus `[CLS]`, `[SEP]` and a margin) and
  `estimateTokens(text)`: an upper bound for bge's WordPiece tokenizer: every character that is not ASCII counts 1 (a
  CJK character is its own token), every ASCII punctuation mark 1, and each run of ASCII letters and digits
  `ceil(length / 3)`. `embeddingText` cuts to `MAX_EMBED_CHARS` (1500) and then, while the estimate is above
  `MAX_EMBED_TOKENS`, to the longest prefix that fits (a binary search over the length; no cut inside a surrogate pair).
  English title + summary (under about 1100 characters) is not cut; a 1500-character CJK text becomes 500 characters.
- The query is at most 200 characters, so it is always under the budget.

### 6. Search timeout (criterion 6)

- `src/search.ts`: `SEARCH_TIMEOUT_MS = 10_000`; `withTimeout(promise, ms)` races the promise against a timer that
  rejects with `search_timeout` and clears the timer when the promise settles. `searchLinks` wraps the `embed` call and
  the Vectorize `query` (each its own 10 s). The error reaches `handleSearch`'s catch: 503 `search_unavailable`, log
  `search_failed` with `error: 'search_timeout'`. The D1 read is not wrapped (not asked; D1 has its own limits).
- `searchLinks(env, query, timeoutMs = SEARCH_TIMEOUT_MS)`, so a unit test can pass a short timeout if fake timers do
  not work in the pool. The timeout tests call `searchLinks` directly (the timer starts at once); the 503 path is
  tested through `handleSearch` with a `searchLinks` failure as today, or by moving the fake clock only after the
  request has reached the hanging fake (`handleSearch` hashes the query and reads KV before the timer exists).

### 7. `no_ai_gateway` is not retried (criterion 7)

- `src/summary.ts` `summarise` and `src/search-index.ts` `embed` throw `new NonRetryableError('no_ai_gateway')`. In
  the Workflow, a missing gateway now fails `summarise` and `summarise (fallback)` at once (summary `null`, link still
  `done` by #5's rule) and `embed` at once (link `failed`), instead of after 30 s + 60 s (+ 120 s) of retries.

### Files

- New: `src/reindex.ts`.
- Changed: `src/search.ts`, `src/search-index.ts`, `src/summary.ts`, `src/process-link.ts`, `src/index.ts`,
  `public/search-view.js`, `wrangler.jsonc`, `worker-configuration.d.ts` (generated), `PROGRESS.md`.
- Tests: `test/search.test.ts`, `test/search-index.test.ts`, `test/summary.test.ts`, `test/process-link.test.ts`,
  `test/links.test.ts`, `test/reindex.test.ts` (new), `test/search-view.test.ts`, `test/delivery-config.test.ts`,
  `test/helpers.ts` (fake index gains `getByIds` / `deleteByIds`; step mocks gain `remove vector`; `makeTestEnv` gains
  `SEARCH_LIMITER` and `REINDEX_LIMITER` fakes).

### Workflow steps

Unchanged, except one step on the failure path:

| Step name       | Service   | Retries / timeout                                                          | Result                |
| --------------- | --------- | -------------------------------------------------------------------------- | --------------------- |
| `remove vector` | Vectorize | `{ limit: 3, delay: '2 seconds', backoff: 'exponential' }`, `'30 seconds'` | `{ removed: linkId }` |

It runs after `mark failed` and `remove objects`, only when `index` returned. Safe to repeat: deleting a missing id is
harmless (Docs brief).

### Decisions and the alternative considered (these go to the decisions log)

- **Search rate limit: a second limiter `SEARCH_LIMITER`, 10 cache misses a minute per IP, 429 `too_many_requests`**
  (fu6, #35): uncached searches cannot use up the gateway's rate limit that new links need. Alternatives: reuse
  `SAVE_LIMITER` with a `search:` key (shares the 20-a-minute setting); a WAF rule (issue 17, needs a custom
  hostname); 503 instead of 429 (would count as a 5xx in the PRD 6.10 load test).
- **A failed `embed` or `index` still fails the link** (fu6, #35): PRD 7. Alternative: `done` without a vector, marked
  for re-indexing (changes PRD 7 and needs a column).
- **Re-index through `POST /api/reindex`, 10 links a call, its own limiter (1 call a minute per IP), `getByIds` to
  find the missing vectors, a failing link skipped and counted** (fu6, #35): no migration, safe to repeat, testable in
  the pool, and it never uses more than 10 of the gateway's 30 a minute. Alternatives: a local script with remote bindings (cannot be tested
  offline, needs Ahmad's login), or an `indexed_at` column (changes the PRD 9 data model).
- **Vectors of failed and re-saved links are removed; search asks Vectorize for 20 and keeps 5** (fu6, #35): orphans
  no longer take result slots. Alternative: over-fetch only, leaving orphans in the index.
- **Embedding text cut by an estimated token budget (500)** (fu6, #35): a dense non-Latin page no longer risks the
  512-token limit. Alternative: a fixed 500-character cut for all text (cuts English summaries too).
- **10 s timeout on the search embed and Vectorize query** (fu6, #35): a hanging service answers 503 instead of
  holding the request. Alternative: no timeout.
- **`no_ai_gateway` is a `NonRetryableError`** (fu6, #35): a configuration error does not get better with retries.

## Tests (written first)

All offline. Workers AI, Vectorize, KV and the limiter are fakes passed in the env or as parameters; Workflow tests mock
the outside steps (now also `remove vector`). The fetch spy still fails any outside call.

Test helpers (`test/helpers.ts`): `fakeIndex` keeps a `Set` of stored ids: `upsert` adds, `deleteByIds` removes (both
answer `{ mutationId }`), `getByIds` returns `{ id, values }` for stored ids; it can be seeded with ids and given an
error per method. A `fakeLimiter(allow | 'throw')` with its `limit` mock. Every search test env gets an always-allow
`SEARCH_LIMITER` fake unless the case is about the limiter (the pool's simulated limiter would refuse the 11th miss a
minute and break unrelated cases); every reindex test env likewise an always-allow `REINDEX_LIMITER` fake.
`makeTestEnv` gets a fake `SEARCH_INDEX`, `SEARCH_LIMITER` and `REINDEX_LIMITER`. `mockOutsideSteps` /
`mockOutsideStepsOk` mock `remove vector` with `{ removed: <linkId> }`.

| Acceptance criterion                                           | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Rate-limit uncached `GET /api/search`                       | `test/search.test.ts`: a miss calls `SEARCH_LIMITER.limit` once with `{ key: <cf-connecting-ip> }` (`unknown` without the header); refused → 429 `{ error: 'too_many_requests' }`, `ai.run`, `query` and KV `put` not called, `search_rate_limited` logged without the IP or the query; a cache hit answers 200 `hit` without calling `limit`, also with a refusing limiter; `bad_query` never calls `limit`; a `limit` that throws → 200 and `search_limiter_failed` logged. `test/search-view.test.ts`: `readSearch` gives "Too many searches. Wait a minute and try again." for `too_many_requests`. `test/delivery-config.test.ts`: `SEARCH_LIMITER` with `simple: { limit: 10, period: 60 }`: `1003` at the top level and in production (equal), `1004` in staging and previews; `REINDEX_LIMITER` with `simple: { limit: 1, period: 60 }`: `1005` at the top level and in production, `1006` in staging and previews; the three limiters' ids are all different in each environment, and no production id appears in previews                                                                                                                                                                                                                                                                                                                                                                                 |
| 2. Decide: a failed `embed` / `index` ends `failed` (kept)     | `test/process-link.test.ts` (existing cases stay): `embed` failing for good → `failed`, `remove objects` ran; `index` failing for good → `failed`. New: after an `embed` or an `index` failure, `remove vector` is not called, because `index` never returned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 3. Re-index `done` links without a vector; they show in search | `test/reindex.test.ts` (real local D1 and R2, fake `AI`, `SEARCH_INDEX`, limiter): of two `done` links one already in the index → only the other is embedded (metadata `kind: 'reindex'`, `linkId`) and upserted under its id; `queued`, `processing` and `failed` links are never embedded; a link with a `null` summary is embedded with the start of its `pages/<id>.md` from R2, without the page with its URL; 12 missing → 10 embedded, answer `{ checked: 12, reindexed: 10, failed: 0, remaining: 2 }`, a second call embeds the last 2; 25 `done` links → `getByIds` called twice (chunks of at most 20); `POST /api/reindex` → 200 with the counts; `GET /api/reindex` → 404; `REINDEX_LIMITER` refused → 429 `too_many_requests` with key `<ip>`, nothing embedded; a permanent embed error (`NonRetryableError`) on the first missing link → the second is still embedded and upserted, answer `{ reindexed: 1, failed: 1, remaining: 1 }`, `reindex_link_failed` logged with the first `linkId`; an upsert error is counted the same way; `getByIds` throwing → 503 `reindex_unavailable`, `reindex_failed` logged, nothing embedded; a `null` summary whose R2 page has a multi-byte character cut by the 1500-byte range → the text ends without U+FFFD. "Shows in search": after a reindex call, `GET /api/search` with a fake `query` that returns the upserted id gives that link (status `done`) |
| 4. Remove orphan vectors; over-fetch and cut to `TOP_K`        | `test/search-index.test.ts`: `removeVector` calls `deleteByIds([linkId])` once and returns `{ removed: linkId }`. `test/process-link.test.ts`: `mark done` failing for good after `index` → `remove vector` returned `{ removed: id }`; `mark done` and `mark failed` both failing for good after `index` → `remove objects` and `remove vector` still ran; `remove vector` failing for good → `vector_not_removed` logged, the link stays `failed`, the instance completes. `test/links.test.ts`: re-saving a `failed` link → `deleteByIds` called with the old id, answer 200 with the new id; `deleteByIds` rejecting → still 200 and `vector_not_removed` logged. `test/search.test.ts`: Vectorize is asked with `topK: 20`; 7 matches where the 2nd is an orphan (no row) and the 4th is `failed` → 5 results, best first, without them; 20 `done` matches → 5 results                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 5. Token-safe embedding text; a 1500-character CJK text embeds | `test/search-index.test.ts`: `estimateTokens` counts each CJK character as 1 and `hello` as 2; `embeddingText` of a title and 1500 CJK characters has `estimateTokens` ≤ 500; an English title + 600-character summary comes back unchanged; a text of emoji is never cut inside a surrogate pair. `embed` of `embeddingText('タイトル', <1500 CJK characters>)` with a fake `ai.run` that rejects any input longer than 512 characters resolves to the vector                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 6. 10 s timeout on the search embed and Vectorize query → 503  | `test/search.test.ts`, calling `searchLinks` directly (fake timers, `advanceTimersByTimeAsync(10_000)`): an `ai.run` that never settles rejects with `search_timeout`; a `query` that never settles → the same; not before 10 s (at 9 s still pending); a normal search leaves no timer behind (`vi.getTimerCount() === 0`). If fake timers fail in the pool: `searchLinks(env, q, 50)` with real timers. Through `handleSearch`: a hanging `ai.run` with `searchLinks`' timeout reached (timers advanced after the request reached the fake) → 503 `search_unavailable`, `search_failed` logged with `search_timeout`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 7. `no_ai_gateway` not retried                                 | `test/summary.test.ts`: `summarise` with an empty gateway id rejects with a `NonRetryableError` whose message is `no_ai_gateway`; `ai.run` not called. `test/search-index.test.ts`: the same for `embed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

## Slices

- [x] 1. Test helpers and config: `SEARCH_LIMITER` and `REINDEX_LIMITER` in `wrangler.jsonc` (top level, production,
      staging, previews), then
      `npx wrangler types`; `test/config.test.ts` and `test/delivery-config.test.ts` green.
- [x] 2. `no_ai_gateway` as `NonRetryableError` in `summarise` and `embed`; `test/summary.test.ts` and the `embed`
      case green.
- [x] 3. `estimateTokens`, `MAX_EMBED_TOKENS` and the cut in `embeddingText`; `test/search-index.test.ts` green.
- [x] 4. `searchLinks`: `withTimeout` on embed and query, `QUERY_TOP_K = 20` and the cut to `TOP_K`; the timeout and
      over-fetch cases of `test/search.test.ts` green.
- [x] 5. `SEARCH_LIMITER` on a cache miss in `handleSearch`; `readSearch` message; the limiter cases of
      `test/search.test.ts` and `test/search-view.test.ts` green.
- [x] 6. `removeVector`; the `remove vector` step in `ProcessLink`; the old vector removed on re-save in
      `requeueFailedLink` (`ctx` passed to `addLink`); `test/process-link.test.ts`, `test/links.test.ts`,
      `test/queue.test.ts` green.
- [x] 7. `src/reindex.ts` and `POST /api/reindex`; `test/reindex.test.ts` green.
- [x] 8. PROGRESS.md: decisions log lines (Design), a fu6 paragraph under "9. Vectorize + KV" with the note for issue
      18 (k6 search script: warm the cache first, use only queries that return results, expect 429 on misses and do
      not count it in `http_req_failed`), Commands for Ahmad rows;
      `test/delivery-progress.test.ts` green. `npm run check` and `npm test -- --run` green.
- [ ] 9. (manual) After the CI deploy: re-index production and staging (Commands for Ahmad); links saved before #6
      show in search.
- [ ] 10. (manual) After the CI deploy: the search limit and the long CJK page (Commands for Ahmad).

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Done |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| fu6 (#35) | No remote resource to create (`SEARCH_LIMITER` namespaces `1003`/`1004` and `REINDEX_LIMITER` `1005`/`1006` are config only; CI deploys them)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |      |
| fu6 (#35) | After the CI deploy, re-index links saved before #6: `curl -s -X POST https://stash-edge.aqasim81.workers.dev/api/reindex` and repeat once a minute (the route allows one call a minute; a 429 means wait) until `"remaining"` equals `"failed"` (0 when every link embedded); Workers Logs `reindex_link_failed` names any link that does not embed (re-save it or leave it). Then search for one of those links in plain words: it shows. The same for staging: `https://stash-edge-staging.aqasim81.workers.dev/api/reindex`. When Access is on (milestone 12), call it from a signed-in browser tab or with an Access service token |      |
| fu6 (#35) | After the CI deploy: run 11 different searches within a minute on the live URL; the 11th says "Too many searches. Wait a minute and try again." (429); the same searches again come from the cache (`x-stash-cache: hit`) and are not limited                                                                                                                                                                                                                                                                                                                                                                                           |      |
| fu6 (#35) | After the CI deploy: save a long Japanese or Chinese page (for example `https://ja.wikipedia.org/wiki/東京都`); it ends `done` and shows in search for a word of its title. AI Gateway → `stash` → Logs: the embedding call succeeded. If a log shows an error for long input elsewhere, note it in the decisions log (the docs do not say what bge does over 512 tokens)                                                                                                                                                                                                                                                               |      |

## Risks and open questions

- **The limiter is approximate and per location:** a script spread over many locations or IPs can still get past
  it, and a per-minute limit cannot cap KV's 1,000 writes a day (one IP needs 100 minutes to use them up; a used-up
  quota only stops caching: the write failure is logged, search still answers). Access (milestone 12) and the WAF
  (issue 17) are the full answer.
- **PRD 10 does not list 429 for search** (nor the 503 `search_unavailable` of #6). PRD.md is not changed; the pull
  request lists it for Ahmad (Auto-decision 1).
- **`POST /api/reindex` is public until Access** (milestone 12): anyone can call it, but it only embeds `done` links
  that have no vector (a finite set, at most 10 a call, 1 call a minute per IP); once all are indexed a call costs
  only a D1 read and `getByIds` calls. A link that never embeds is tried again on every call (at most 10 such links
  a call); Ahmad re-saves or ignores it.
- **A gateway 429 during a re-index call** fails each remaining link of that call; they count as `failed` and are
  tried again on the next call (a minute later).
- **The k6 search test of PRD 6.10 (issue 18) will see 429s:** answers without results are never cached, and while
  the cache is cold many virtual users miss at once before the `waitUntil` write lands; k6 counts a 429 in
  `http_req_failed` by default. Issue 18's script should warm the cache, use only queries that return results, and
  treat 429 as expected (note in PROGRESS.md).
- **Orphans are still possible:** if the `index` step's upsert lands but the step then throws or times out, `indexed`
  stays false and `remove vector` does not run. The over-fetch (20) keeps such orphans from shrinking results.
- **Eventual consistency:** a vector upserted by one reindex call may not show in `getByIds` for a few seconds, so a
  call right after may embed the same link again (harmless `upsert`, one extra embedding).
- **A timed-out embed is not cancelled:** `Promise.race` stops waiting; the Workers AI call may still finish and
  spend neurons.
- **The token estimate is an estimate:** exact for CJK (one token per character), approximate for Latin text
  (`ceil(run / 3)` per word is above the usual rate of about 4 characters per token). A rare string of odd ASCII pieces
  could still pass 512 tokens; if bge errors on it, the link ends `failed` as today.
- **Deleting a missing vector id is not documented:** `remove vector` runs only after `index` returned, and the
  re-save removal catches any error and logs it.
- **Links that failed before this change** keep their vectors until re-saved (the re-save removes the old one) or
  forever if never re-saved; the over-fetch keeps them from shrinking results.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Criterion 1 ("needs a product decision"): build the search rate limit (`SEARCH_LIMITER`, 10 cache misses a
   minute per IP, 429 `too_many_requests`), not BLOCKED.** Why: it is the criterion's own first option; it is undone
   by removing one binding and a few lines; PRD.md is not edited (PRD 10's table already omits #6's 503) and U7
   ("nobody else can ... flood my app") and PRD 11 (Cost: "the rate limit caps how fast costs can grow") support it;
   cached answers are not limited, so the PRD 6.10 load test needs only a warm cache and queries with results (Risks).
   Note: the issue text says "stop with BLOCKED" for product decisions; the run follows CLAUDE.md's narrower rule
   (BLOCKED only for a decision that cannot be undone or that changes PRD.md or the scope). **Ahmad: please confirm
   this criterion in the pull request.** Alternatives: stop with BLOCKED until Ahmad decides; 503 instead of 429;
   reuse `SAVE_LIMITER`.
2. **Criterion 2 ("needs a product decision"): a failed `embed` or `index` still ends the link `failed`; no code
   change.** Why: PRD 7 defines `done` as including the search index; the other option changes PRD 7 (and needs a
   "marked for re-indexing" column, a PRD 9 change), which only Ahmad can do. Criterion 5 and the `NonRetryableError`
   changes remove the likely causes; the re-index route (criterion 3) would pick such links up if PRD 7 changes later.
   The criterion's "Done when a link whose embedding fails keeps its R2 objects" is therefore deliberately **not**
   met; it belongs to the option not taken. **Ahmad: please confirm this criterion in the pull request.**
   Alternative: end `done` without a vector, keeping the R2 objects (stop with BLOCKED to ask for the PRD change).
3. **Criterion 3: a route `POST /api/reindex` (10 links a call, its own `REINDEX_LIMITER` of 1 call a minute per IP;
   a link that fails is logged, counted and skipped), not a script.** Why: testable offline in the pool, no
   migration, no local login with remote bindings; safe to repeat; at most 10 embeddings a minute per IP, so new
   links keep their share of the gateway. Alternative: a
   script with remote bindings run by Ahmad, or a column that records indexing.
4. **Criterion 4: `remove vector` runs only when `index` returned; a re-save removes the old id's vector in
   `ctx.waitUntil()`; search asks for 20.** Why: no Vectorize call on failures that never indexed; the save answer is
   not slowed; 20 leaves room for many orphans at no documented extra cost. Alternative: always delete on failure, or
   over-fetch only.
5. **Criterion 5: cap by an estimated token budget of 500 without knowing bge's behaviour over 512 tokens.** Why: the
   docs do not say, the run cannot call Workers AI, and a cap is harmless if bge truncates silently. Ahmad's manual
   check records the real behaviour. Alternative: a manual check first, then a follow-up.
6. **Criterion 6: the D1 read in search gets no timeout.** Why: the criterion names the embed and the Vectorize query.
   Alternative: wrap all three.
7. **Criterion 7: `embed`'s `no_ai_gateway` becomes a `NonRetryableError` too.** Why: the criterion calls `embed`'s
   error the model, but `embed` also throws a plain `Error` today. Alternative: change only `summarise`.
8. **Build: a byte range cut inside a UTF-8 character is dropped with `TextDecoder.decode(bytes, { stream: true })`**
   (the decoder holds back the incomplete sequence), not by stripping a trailing U+FFFD. Why: a U+FFFD that is really
   in the page stays, and no string search is needed. Alternative: `object.text()` and strip a trailing U+FFFD.
9. **Build: `estimateTokens` counts whitespace as 0 and each non-ASCII code point (an emoji included) as 1.** Why: the
   plan's rule names letters, digits, punctuation and non-ASCII characters only; WordPiece splits on whitespace without
   making a token of it. Alternative: count whitespace too (shorter cuts for English text).
10. **Build: a refused re-index logs `reindex_rate_limited`** (the plan names no event; search's `search_rate_limited`
    is the pattern). Alternative: no log.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES

Must fix:

1. Reindex can get stuck behind one bad link. `reindexLinks` embeds the missing links in `created_at` order and turns any error into a 503. So a `done` link whose embed fails for good (a `NonRetryableError`, for example 5028/3036) is first on every call, `remaining` never reaches 0, and the links after it are never indexed. Catch errors per link: log `reindex_link_failed` (with `linkId`), count it under a `failed` field and go on. Return 503 only when the whole call fails (D1, `getByIds`) or when every embed fails because of the gateway (a 429). Replace the test "embed error on the second link → 503" with: a permanent error on link 1, link 2 is still indexed, and the answer counts 1 as `failed`.
2. Reindex can use up the gateway budget that criterion 1 protects. The route uses `SEARCH_LIMITER`, which allows 10 calls a minute per IP. At up to 10 embeds a call, one IP can start about 100 embeds a minute against the gateway's 30. That fails new links at `embed`, which is what criterion 1 is meant to prevent, and it contradicts Design 1 ("leaves at least 20 of 30"). Fix it with a separate `REINDEX_LIMITER` (for example `limit: 1, period: 60`, its own namespace ids for production and staging, and a delivery-config test), or cap a call's embeds so that limit × batch stays at 10 or less a minute.
3. The claim "the PRD 6.10 k6 read test stays answered from KV" (Design 1, Auto-decision 1) is only partly true. Answers with no results are never cached. When the cache is cold, many virtual users miss at once before the `waitUntil` write lands. k6's `http_req_failed` counts 429s by default. Correct the text, and add a Risk and a PROGRESS.md note for issue 18: warm the cache, use only queries that return results, and treat 429 as an expected status.

Suggestions:

- Auto-decisions 1 and 2 are acceptable under the BLOCKED rule. Neither changes PRD.md, and both can be undone. But the issue text says "stop with BLOCKED" for product decisions, and criterion 2's "Done when ... keeps its R2 objects" is deliberately not met. The pull request should say so plainly and leave both criteria for Ahmad to confirm.
- `reindexText`: a ranged R2 `get` of 1500 bytes can cut a UTF-8 character in half. Drop a trailing U+FFFD after decoding.
- Orphan vectors are still possible after this change. If the `index` step's upsert lands but the step then times out or throws, `indexed` stays false. The over-fetch covers this; mention it in Risks.
- In `markFailed`, put `remove vector` in the same `finally` as `remove objects`, so it also runs when `mark failed` throws. Add a test for that case.
- Fake timers: `handleSearch` awaits the digest and the KV read before the timer exists. The tests should call `searchLinks` directly, or advance the timers after the request has started.

Changes after the re-review (Claude): all four suggestions taken (wording only: test row 2, the extra table cell,
`handleReindex` in `src/reindex.ts` with the `unknown` key, a Risk for a gateway 429 during a re-index call).

Changes after the review (Claude): must-fix 1: `reindexLinks` logs, counts (`failed`) and skips a failing link; 503
only when the D1 read or `getByIds` fails; tests replaced. Must-fix 2: a separate `REINDEX_LIMITER` (1 call a minute
per IP, namespaces 1005/1006) with config tests. Must-fix 3: the load-test claim corrected in Design 1 and
Auto-decision 1, a Risk added, and slice 8 puts the note for issue 18 in PROGRESS.md. All suggestions taken:
Auto-decisions 1 and 2 ask Ahmad to confirm and say criterion 2's "Done when" is not met; the trailing broken
character is dropped (test); the remaining orphan case is in Risks; `remove vector` runs in the same `finally` as
`remove objects` (test); the timeout tests call `searchLinks` directly.

### Plan re-review (plan-reviewer, 2026-12-21)

Must-fix 1 is resolved. Design 3 logs, counts and skips each failing link, and returns 503 only when D1 or `getByIds` fails. Tests cover a permanent embed error and an upsert error. The Commands use "until `remaining` equals `failed`". Must-fix 2 is resolved. `REINDEX_LIMITER` is set to 1 a minute in namespaces 1005 and 1006, and it appears in Design 1 and 3, the helpers, the delivery-config test, slice 1, Commands, Risks and Auto-decision 3. One IP can now start at most 10 embeds a minute, which matches "leaves 20 of 30". The existing `production.ratelimits toEqual top level` test still holds. Must-fix 3 is resolved: Design 1, Risks, Auto-decision 1 and slice 8 now carry the issue-18 note. Nothing is left over from the old design. `SAVE_LIMITER` appears only as a rejected alternative and as the id precedent, and no per-link 503 is left. Every criterion still maps to tests and slices. Criterion 2 is an explicit Auto-decision for Ahmad to confirm. No remote command is run by Claude.

Must fix: none.

Suggestions:

- Tests table, row 6 ends with a stray `|     |` (an extra empty cell); remove it when the table is next formatted.
- Test row 2: "in both cases" is ambiguous. Say that `remove vector` is not called after an `embed` or `index` failure, because `index` never returned in either case.
- If the gateway answers 429 during a reindex call, all 10 links are counted as `failed`. A short note in Risks would help: "a call during gateway throttling counts every link failed; call again later".
- Design 3: say which file `handleReindex` lives in (presumably `src/reindex.ts`), and that the limiter key uses `ip ?? 'unknown'`, as search does.

Verdict: PLAN OK
