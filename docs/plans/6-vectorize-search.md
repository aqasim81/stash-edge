# Plan: [9] Vectorize + KV: search by meaning with a cache (#6)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/6-vectorize-search
Spec: PRD.md section 6.2 steps 5 and 6, section 6.4, section 7 (`done` includes the search index), section 8 (bindings
`SEARCH_INDEX`, `CACHE`), section 10 (`GET /api/search?q=`), section 12 (Vectorize needs the account locally)

## Goal

Each processed link is embedded (title + summary) with a Workers AI embedding model, through AI Gateway, and
`upsert`ed into Vectorize with the link id as vector id. `GET /api/search?q=` embeds the query, asks Vectorize for the 5
nearest vectors, reads those links from D1 and answers `{ query, results }`, best first, each with a `score`. The same
query within 5 minutes is answered from KV; the cache write runs in `ctx.waitUntil()`. The page has a search box.

## Docs brief

From the docs-researcher (December 2026), the generated `worker-configuration.d.ts` and the Cloudflare API spec (MCP
`search`).

**Workers AI embeddings**

- `@cf/google/embeddinggemma-300m` was retired on 2026-11-20 (410, error 5028). Its named replacement is
  `@cf/google/embeddinggemma-2`. No bge or qwen3 embedding model is on the 2026-05 or 2026-11 deprecation lists.
  [deprecations 2026-11](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/),
  [2026-05](https://developers.cloudflare.com/changelog/post/2026-05-08-planned-model-deprecations/)
- Candidates ([pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)):
  - `embeddinggemma-2`: 768 dimensions, 8,192 input tokens, 154 neurons per million input tokens.
  - `bge-base-en-v1.5`: 768 dimensions, 512 input tokens, 6,058 neurons per million.
  - `bge-m3`: 1,024 dimensions, 512 input tokens, 1,075 neurons per million.
  - `qwen3-embedding-0.6b`: 1,024 dimensions, 8,192 input tokens, 1,075 neurons per million.
  - Free plan: 10,000 neurons a day.
- `bge-base-en-v1.5`: `env.AI.run('@cf/baai/bge-base-en-v1.5', { text: [...], pooling? })` returns
  `{ shape, data: number[][], pooling }`. The default pooling is `mean`; `cls` is more accurate on longer inputs; `cls`
  and `mean` vectors must not be mixed. It is typed in `AiModelList`.
  [model](https://developers.cloudflare.com/workers-ai/models/bge-base-en-v1.5/)
- `embeddinggemma-2` takes `input` (the launch post shows `messages`), needs task prefixes for queries and documents,
  and answers OpenAI-style. It is **not** in the generated `AiModelList` of this repo, and its Free-plan availability
  could not be confirmed. [model](https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/)
- Any `env.AI.run` call takes `{ gateway: { id, metadata, ... } }`. The gateway cache is documented for "text and image
  responses" only, so caching of embedding calls is unconfirmed, and the AI Search docs advise against it. KV is the
  real search cache. [binding methods](https://developers.cloudflare.com/ai-gateway/usage/worker-binding-methods/),
  [caching](https://developers.cloudflare.com/ai-gateway/features/caching/)

**Vectorize (V2)**

- Binding: `"vectorize": [{ "binding": "SEARCH_INDEX", "index_name": "..." }]`.
  [client API](https://developers.cloudflare.com/vectorize/reference/client-api/)
- Create: `POST /accounts/{account_id}/vectorize/v2/indexes` with `{ name, description?, config: { dimensions, metric } }`
  (metric `cosine` | `euclidean` | `dot-product`; name `^[a-z][a-z0-9_-]*[a-z0-9]$`); 201. The config cannot be changed
  later. [create indexes](https://developers.cloudflare.com/vectorize/best-practices/create-indexes/)
- Cosine scores range from -1 to 1; **higher is more similar**. Scores are approximate unless `returnValues: true`.
  [query vectors](https://developers.cloudflare.com/vectorize/best-practices/query-vectors/)
- `insert` skips existing ids; `upsert` overwrites the whole vector. Both are asynchronous, return a `mutationId`, and
  a vector is typically queryable within a few seconds.
- `query(vector, { topK, returnValues, returnMetadata })` returns `{ count, matches: [{ id, score, values?, metadata? }] }`.
  `topK` defaults to 5, at most 100 (50 with values or all metadata).
- Limits: vector id at most 64 bytes (a UUID fits); metadata 10 KiB; dimensions at most 1,536; Free plan 100 indexes,
  5 million stored dimensions (about 6,500 vectors at 768) and 30 million queried dimensions a month.
  [limits](https://developers.cloudflare.com/vectorize/platform/limits/),
  [pricing](https://developers.cloudflare.com/vectorize/platform/pricing/)
- Local: Vectorize has no local simulation; `"remote": true` on the binding makes `wrangler dev` use the remote index
  (`remote: false` is rejected). In the Vitest pool it is "remote only (mock offline)": with no remote connection the
  binding is unavailable, so tests pass a fake in the `env` argument. `remoteBindings: false` stops the remote
  connection, so a `remote: true` binding is simply unavailable in tests.
  [local development](https://developers.cloudflare.com/workers/local-development/),
  [vitest](https://developers.cloudflare.com/workers/testing/vitest-integration/)

**Workers KV**

- Binding: `"kv_namespaces": [{ "binding": "CACHE", "id": "..." }]`. Create: `POST /accounts/{account_id}/storage/kv/namespaces`
  `{ title }` (a duplicate title is a 400). [KV commands](https://developers.cloudflare.com/kv/reference/kv-commands/)
- `put(key, value, { expirationTtl })`: minimum TTL 60 s; more than one write a second to the same key is a 429;
  writes can take up to 60 s to show elsewhere. `get(key, 'json')` gives `null` for a missing key.
  [write](https://developers.cloudflare.com/kv/api/write-key-value-pairs/),
  [read](https://developers.cloudflare.com/kv/api/read-key-value-pairs/)
- Keys at most 512 bytes. Free plan: 100,000 reads and 1,000 writes a day.
  [limits](https://developers.cloudflare.com/kv/platform/limits/)
- `ctx.waitUntil()` suits the cache write (the response does not depend on it); at most 30 s after the response; do
  not destructure `ctx`. [Workers best practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/)

**Workflows and previews**

- A step result may be up to 1 MiB; a 768-number vector is about 15 KB of JSON. One outside service per step.
  [limits](https://developers.cloudflare.com/workflows/reference/limits/),
  [rules](https://developers.cloudflare.com/workflows/build/rules-of-workflows/)
- Previews inherit nothing: `vectorize`, `kv_namespaces`, `ai` and `vars` each need an entry under `previews`, and are
  supported there. [previews configuration](https://developers.cloudflare.com/workers/previews/configuration/)

## Design

### Remote resources (created through the Cloudflare MCP server in slice 1)

The plan stage ran `GET /accounts/${accountId}/vectorize/v2/indexes` and `GET /accounts/${accountId}/storage/kv/namespaces`
on 2026-12-21: both lists are empty.

| Resource        | Name                   | Used by                                 | Create call (one request each)                                                                                            |
| --------------- | ---------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Vectorize index | `stash-search`         | production and local `npm run dev`      | `POST /accounts/${accountId}/vectorize/v2/indexes` `{ name, description, config: { dimensions: 768, metric: 'cosine' } }` |
| Vectorize index | `stash-search-staging` | staging (its Workflow) and the previews | same                                                                                                                      |
| KV namespace    | `stash-cache`          | production and local `npm run dev`      | `POST /accounts/${accountId}/storage/kv/namespaces` `{ title: 'stash-cache' }`                                            |
| KV namespace    | `stash-cache-staging`  | staging and the previews                | `{ title: 'stash-cache-staging' }`                                                                                        |

- The index's `dimensions` must equal the embedding model's output (768 for `@cf/baai/bge-base-en-v1.5`); it cannot be
  changed after creation (a new model means a new index).
- No metadata index is needed: search reads the rows from D1 by id; no filter on the vector side.
- The index is named `stash-search`, not `stash-links`, so it is not confused with the queue `stash-links` in
  dashboards and logs (plan review).

### Bindings in `wrangler.jsonc` (names from PRD section 8)

- `"vectorize": [{ "binding": "SEARCH_INDEX", "index_name": "stash-search", "remote": true }]` and
  `"kv_namespaces": [{ "binding": "CACHE", "id": "<stash-cache id>" }]` at the top level and in `env.production` (exact
  copy, #3). `remote: true` only matters for `wrangler dev` (Vectorize has no local simulation; without it the local
  `index` step would fail and every locally saved link would end `failed`); a deploy ignores it. Slice 2 runs the
  whole test suite after adding it: if the Vitest pool refuses a `remote: true` binding with `remoteBindings: false`,
  the flag is dropped and local links end `failed` at `index` (recorded as an Auto-decision, local check in slice 9).
- `env.staging`: `stash-search-staging` and the `stash-cache-staging` id.
- `env.staging.previews`: `AI`, `SEARCH_INDEX` (`stash-search-staging`), `CACHE` (`stash-cache-staging`) and the var
  `AI_GATEWAY: "stash-staging"`, so search works on a pull request preview (it reads what the staging Workflow indexed).
  The docs confirm all four are supported under `previews`. Previews still bind no `BROWSER` and no consumer: they
  never run the Workflow. This changes two #4/#5 config tests ("previews bind neither BROWSER nor AI", "previews set no
  AI_GATEWAY"); the test-writer rewrites them (Auto-decision 4).
- Then `npx wrangler types` (rule 5).

### Files

- `src/search-index.ts` (new). Each function takes its bindings as parameters, so tests pass fakes.
  - Constants: `EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5'`, `EMBEDDING_DIMENSIONS = 768`, `EMBEDDING_POOLING = 'cls'`
    (the same pooling for links and queries; `cls` and `mean` vectors are not comparable), `MAX_EMBED_CHARS = 1500` (the model reads at most 512 tokens; 1500
    characters is about 400).
  - `embeddingText(title, summary, excerpt)`: `title` (or `Untitled`) and the summary, joined by a blank line; when the
    summary is `null` (#5 allows an empty summary), the first part of the page excerpt instead, so the link is still
    findable. Cut to `MAX_EMBED_CHARS`.
  - `embed(ai, gatewayId, text, metadata): Promise<number[]>`: one
    `ai.run(EMBEDDING_MODEL, { text: [text], pooling: 'cls' }, { gateway: { id: gatewayId, metadata } })`; returns
    `data[0]`. Throws `no_ai_gateway` when `gatewayId` is empty (like `summarise`), `embedding_empty` when `data[0]` is
    missing, and `embedding_dimensions: <n>` when its length is not 768. Permanent Workers AI errors
    (`isPermanentAiError` from `src/summary.ts`) become a `NonRetryableError` with the same message.
  - `indexLink(index, linkId, vector): Promise<{ indexed: string }>`: one
    `index.upsert([{ id: linkId, values: vector }])`; returns `{ indexed: linkId }` (truthy, for step mocks). Logs
    `link_indexed` (`linkId`, `mutationId`).
- `src/search.ts` (new): the request handler and its helpers.
  - `MAX_QUERY_CHARS = 200`, `TOP_K = 5`, `CACHE_TTL_SECONDS = 300` (KV's minimum `expirationTtl` is 60).
  - `normaliseQuery(raw)`: trims, collapses whitespace and lower-cases; `null` for a missing, empty or too long `q`
    (→ 400 `bad_query`). The normalised query is what is embedded, hashed and echoed, so the embedding and the cache
    key always agree.
  - `cacheKey(query)`: `search:v1:` + SHA-256 hex of the normalised query (KV keys are at most 512 bytes; the hash
    keeps them short and keeps the raw text out of key listings). `v1` lets a later change of model or result shape
    skip old entries.
  - `searchLinks(env, query)`: `embed(...)` (metadata `{ kind: 'search' }`), then
    `SEARCH_INDEX.query(vector, { topK: 5, returnValues: false, returnMetadata: 'none' })`, then one D1 query
    `SELECT id, url, title, summary, status, screenshot_key, created_at FROM links WHERE status = 'done' AND id IN (?, ?, …)`
    with one bound `?` per match id (bound parameters only; no match → no query). Returns those fields plus `score`,
    in the order of the matches (best first); a match without a `done` row (an old vector of a re-saved or failed
    link) is dropped.
  - `handleSearch(request, env, ctx)`: `bad_query` → 400. KV `get(key, 'json')`: a hit answers 200 with the cached
    `{ query, results }` and header `x-stash-cache: hit`. A miss runs `searchLinks`, answers 200 with `x-stash-cache: miss`
    and writes `{ query, results }` with `expirationTtl: 300` inside `ctx.waitUntil()`; a failed KV write is only logged
    (`search_cache_write_failed`). A failing embed, Vectorize query or D1 read (anything `searchLinks` throws)
    answers 503 `search_unavailable` and logs `search_failed` with the error message only (no query text: the query
    is user data). A failing KV `get` is logged (`search_cache_read_failed`) and treated as a miss. Logs `search` (`cache: 'hit' | 'miss'`,
    `results`).
- `src/index.ts`: route `GET /api/search` to `handleSearch(request, env, ctx)`; `fetch` gains its `ctx` argument.
- `src/process-link.ts`: two steps after the summary steps, before `mark done` (below).
- `public/search-view.js` (new, no DOM): `searchView(result)` returns `{ text, summary, scoreText, href }`: the title (or
  URL) as text, the summary or `null`, the score as `0.83`, and the link's URL as `href` only for `http:`/`https:`
  URLs (else `null`). `readSearch(reply)` (or the existing `readReply`) maps `bad_query` to "Type what you are
  looking for." and `search_unavailable` to "Search is not available right now.".
- `public/app.js`: a search form handler: `GET /api/search?q=` with `encodeURIComponent`, then a result list built with
  `textContent` and `a.href` (never HTML); "No matches." for an empty list.
- `public/index.html`: a `<form id="search">` with `<input id="q" type="search" maxlength="200">` and a button above
  the list, and `<ul id="results">`; a small CSS rule for `.score`.
- `public/reply.js`: messages for `bad_query` and `search_unavailable` if `readReply` holds the code-to-message map.
- `PROGRESS.md`: decisions log lines, a section "9. Vectorize + KV", milestone status, demo step 3 ("Search in plain
  words") made concrete, Commands for Ahmad rows.

### Workflow steps

Steps of #4, #29 and #5 are unchanged; the new steps come between the summary steps and `mark done`.

| Step name   | Service                   | Retries / timeout                                                          | Result                 |
| ----------- | ------------------------- | -------------------------------------------------------------------------- | ---------------------- |
| `embed`     | Workers AI via AI Gateway | `{ limit: 3, delay: '30 seconds', backoff: 'exponential' }`, `'1 minute'`  | `{ vector: number[] }` |
| `index`     | Vectorize                 | `{ limit: 3, delay: '5 seconds', backoff: 'exponential' }`, `'30 seconds'` | `{ indexed: linkId }`  |
| `mark done` | D1                        | default                                                                    | none                   |

- `embed` input: `embeddingText(page.title, summary, page.text)`; metadata `{ linkId, kind: 'link' }`. Its result is
  768 numbers (about 15 KB as JSON), well under 1 MiB, and it returns an object, so a step mock is truthy.
- `index` upserts with the link id as vector id: a retry or a replay overwrites the same vector, never adds a second.
- A failed `embed` or `index` (after its retries) fails the link like any other step: `mark failed`, `remove objects`
  (Auto-decision 2: PRD 7 says `done` means "title, summary, screenshot and search index are ready").
- `embed` waits 30 s, then 60 s, then 120 s between attempts, like the summary steps: it shares the gateway's 30 a
  minute rate limit.
- A replay gets the cached step results, so a retry of `mark done` never embeds again.
- A vector of a link that later fails (`mark done` fails for good after `index`) stays in the index; search drops it
  because its row is not `done`. Removing it in `remove objects` would add a second outside service to that step
  (Follow-ups).

### Decisions and the alternative considered (these go to the decisions log)

- **Embedding model `@cf/baai/bge-base-en-v1.5`, 768 dimensions, cosine, `cls` pooling:** current (on no deprecation
  list), typed in `AiModelList`, plain `{ text }` input; a link's title and summary (under 1500 characters) is about
  400 tokens, so about 2.5 neurons per embedding. Alternative: `@cf/google/embeddinggemma-2` (40 times cheaper, 8k
  context), not in the generated types, Free-plan availability unconfirmed and it needs task prefixes; a later switch
  means a new index and a re-index. `embeddinggemma-300m` is retired.
- **The embedding text is title + summary; without a summary, title + the start of the excerpt:** the issue asks
  for title + summary; an empty summary must not make a link unfindable.
- **Embedding calls go through AI Gateway** (`AI_GATEWAY`, metadata `kind`): PRD 6.7b, one gateway for every
  Workers AI call, so cost and logs show in one place. The gateway cache is not relied on (not documented for
  embeddings); KV is the search cache. Alternative: call the model directly, which keeps search out of the
  30-a-minute gateway rate limit.
- **A failed embed or index fails the link:** PRD 7 defines `done` as including the search index. Alternative: end
  `done` without a vector (like an empty summary), which keeps the screenshot but leaves the link unfindable silently.
- **Search reads the rows from D1 by id, not from Vectorize metadata:** D1 stays the source of truth, a re-saved or
  failed link drops out, and no metadata has to be kept in sync. Alternative: store title and URL as vector
  metadata and skip D1 (one call fewer, but stale after changes).
- **KV cache: key = SHA-256 of the lower-case query, value = the whole answer, 5 minutes, written in
  `ctx.waitUntil()`:** the answer is not slowed by the write; a link saved in those 5 minutes shows on the next miss.
  Alternative: the Cache API (per data centre, not global).
- **Separate index and namespace for staging and previews:** previews and staging never touch production data (#3).

## Tests (written first)

All offline. Workers AI, Vectorize and KV are fakes passed in the env or as parameters (`vi.fn`); Workflow tests mock
the `embed` and `index` steps with `mockStepResult` / `mockStepError`. The fetch spy still fails any outside call.

| Acceptance criterion                                                                      | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embedding step for title + summary; `upsert` into Vectorize with the link id as vector id | `test/search-index.test.ts`: `embeddingText` joins title and summary, uses `Untitled` for a `null` title, uses the excerpt start when the summary is `null`, cuts to 1500 characters. `embed` calls `ai.run` once with `@cf/baai/bge-base-en-v1.5`, `{ text: [text], pooling: 'cls' }`, `options.gateway.id === 'stash'` and the metadata; returns `data[0]`; throws `no_ai_gateway` without calling the model for an empty gateway id; throws for a missing `data[0]` and for a vector that is not 768 long; a 3036 error becomes a `NonRetryableError`, another error is rethrown unchanged. `indexLink` calls `upsert` once with `[{ id: linkId, values }]` (never `insert`) and returns `{ indexed: linkId }`. The Workflow builds the embedding input only through `embeddingText(page.title, summary, page.text)`, so these unit tests are the proof of "title + summary" (Workflow instances use the pool's own env, where `AI` and `SEARCH_INDEX` cannot be faked). `test/process-link.test.ts`: the step-order case also waits for `embed` (its mocked `{ vector }` result) and `index` (`{ indexed: id }`) and the link ends `done` with the summary; `embed` failing for good: the link ends `failed`, `index` and `mark done` gave no result; `index` failing for good: `failed`, `mark done` gave no result. Every existing Workflow test also mocks `embed` and `index` (`mockOutsideSteps`, `mockOutsideStepsOk`) |
| `GET /api/search?q=` returns up to 5 links with `score`, best first; 400 `bad_query`      | `test/search.test.ts` (fake `AI`, `SEARCH_INDEX`, `CACHE` on the env, real local D1): three `done` links matched with scores 0.9, 0.7, 0.8 come back ordered 0.9, 0.8, 0.7 with `score` and their title and summary; `query` echoes the normalised query; Vectorize is asked with `topK: 5`; a match whose row is `failed` or missing is dropped; no matches gives `results: []` and no D1 query; missing `q`, empty, whitespace-only and 201 characters give 400 `{ error: 'bad_query' }` without calling AI, Vectorize or KV; an embed error, a Vectorize error and a D1 error (a `DB` fake whose `prepare` throws) each give 503 `search_unavailable` and log `search_failed`; a search with a unique query text never shows that text in `consoleText`; `POST /api/search` is 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Same query within 5 minutes answered from KV; cache write with `ctx.waitUntil()`          | `test/search.test.ts`: an answer without results is never put (a second call is a miss again); the first call with results is `x-stash-cache: miss` and puts `{ query, results }` under `search:v1:<sha-256 hex>` with `expirationTtl: 300`; a second call with the same query (other case, extra spaces) is `x-stash-cache: hit`, gives the same body (`query` is the normalised, lower-case query) and calls neither `ai.run` nor `query`; `ai.run` got the lower-case query; the put happens inside `waitUntil`: the test calls `handler.fetch(request, env, fakeCtx)` directly (not `callFetch`, whose `waitOnExecutionContext` would hang) with a fake ctx that records `waitUntil` promises and a `put` that never settles, the response still resolves, and the recorded promise is the put; a failing KV `get` is a miss (200); a `put` that rejects still gives 200 and logs `search_cache_write_failed`; `cacheKey` is the same for `Pricing` and `pricing` and at most 512 bytes                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Search box on the page                                                                    | `test/search-view.test.ts`: `searchView` gives title (or URL) as text, the summary or `null`, `scoreText` `0.83` for 0.8251, `href` for an `https:` URL and `null` for a `javascript:` URL; markup in a title comes back as the same string. Static checks on `public/app.js` (`?raw`): no `innerHTML` / `outerHTML` / `insertAdjacentHTML`, it fetches `/api/search?q=` with `encodeURIComponent`; on `public/index.html` (`?raw`): a form `id="search"` with an input `type="search"` and a `<ul id="results">`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Config: bindings per environment                                                          | `test/delivery-config.test.ts`: `SEARCH_INDEX` is `stash-search` at the top level and in production (equal to each other, both `remote: true`), `stash-search-staging` in staging and previews; `CACHE` has a non-empty `id` at the top level equal to production's, staging's id differs and previews use staging's; previews bind `AI` and set `AI_GATEWAY` to `stash-staging` (replaces the two old "previews have no AI / no AI_GATEWAY" cases); `PROD_VALUES` gains `stash-search`, `stash-cache` and the production KV id, so no production value appears in previews                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Tests mock Vectorize, KV and Workers AI                                                   | All of the above use fakes; no test needs remote bindings (`remoteBindings: false` stays). `test/delivery-progress.test.ts`: the demo script has a search step naming `/api/search` or "Search" with KV                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Slices

- [x] 1. Remote resources through the Cloudflare MCP server: GET the Vectorize indexes and KV namespaces again; for
      each of `stash-search`, `stash-search-staging` (768, cosine) and `stash-cache`, `stash-cache-staging` that is
      missing, one POST with the body in Design. Retry a failed POST once. If it still fails, stop: a binding to a
      missing index or namespace breaks the CI deploy after the merge, so write it under Auto-decisions as OPEN with
      the dashboard steps for Ahmad and end `BLOCKED`. Record each id and config as the API returns them in this plan
      and in PROGRESS.md "Commands for Ahmad" (done).
      **Done 2026-12-21:** GET: no indexes, no namespaces. Created Vectorize `stash-search` (created 2026-12-21T02:10:56Z)
      and `stash-search-staging` (2026-12-21T02:11:00Z), each `{ dimensions: 768, metric: 'cosine' }`, no description
      (the runner guard refused a description with parentheses); KV `stash-cache` id
      `16177270b1c145f88d23807cfd5b6473` and `stash-cache-staging` id `b026b781c7df4150875bebd8caa7399c`.
- [x] 2. Config: bindings and the previews block in `wrangler.jsonc`, then `npx wrangler types`; `test/config.test.ts`
      and `test/delivery-config.test.ts` green. If the pool refuses `remote: true`, drop the flag, have the
      test-writer change the config case that requires it, and record it under Auto-decisions.
- [x] 3. `src/search-index.ts`; `test/search-index.test.ts` green.
- [x] 4. `src/process-link.ts`: the `embed` and `index` steps; test helpers mock them; `test/process-link.test.ts` and
      `test/queue.test.ts` green.
- [x] 5. `src/search.ts` and the route in `src/index.ts`; `test/search.test.ts` green.
- [x] 6. `public/search-view.js`, `public/app.js`, `public/index.html` (and `public/reply.js`); `test/search-view.test.ts`
      green. Check with `npm run dev` that the page loads and the list still renders; the search itself needs the
      remote index (slice 8).
- [x] 7. PROGRESS.md: decisions log lines, section "9. Vectorize + KV", milestone status, demo step 3;
      `test/delivery-progress.test.ts` green. `npm run check` and `npm test -- --run` green.
- [ ] 8. (manual) After the CI deploy: save three links on different topics (for example
      `https://developers.cloudflare.com/vectorize/`, `https://developers.cloudflare.com/r2/pricing/`,
      `https://developers.cloudflare.com/workers-ai/`); when they are `done`, search "storage prices": the R2 pricing
      page comes first, with a score. Search again: the response header `x-stash-cache` is `hit` (devtools → Network).
      Dashboard → Storage & databases → Vectorize → `stash-search`: 3 vectors; KV → `stash-cache`: one `search:v1:` key.
      AI Gateway → `stash` → Logs: the embedding calls (model `@cf/baai/bge-base-en-v1.5`, metadata `kind`).
- [ ] 9. (manual) Locally: `npx wrangler login`, then `npm run dev`; save a link: it ends `done` (its vector goes to
      the remote `stash-search` index through `remote: true`); search finds it. If slice 2 had to drop `remote: true`,
      local links end `failed` at `index` instead, as recorded in Auto-decisions.

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Done |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 9 (#6)    | Vectorize indexes `stash-search`, `stash-search-staging` (768 dimensions, cosine) and KV namespaces `stash-cache`, `stash-cache-staging`: checked or created by the 9 build stage through the Cloudflare MCP server (no command for Ahmad; the result is recorded here). If the build notes one could not be created: dashboard → Storage & databases → Vectorize → Create index (768, cosine) or KV → Create namespace with that name, then put the KV id in `wrangler.jsonc` |      |
| 9 (#6)    | After the CI deploy: save three links on different topics; search "storage prices" on the live URL; the matching page is first with a score; the same search again has `x-stash-cache: hit`. Vectorize → `stash-search` shows the vectors; KV → `stash-cache` the `search:v1:` key; AI Gateway → `stash` → Logs the embedding calls                                                                                                                                            |      |
| 9 (#6)    | Links saved before this deploy have no vector and do not show in search; saving them again returns them unchanged. The re-index follow-up issue (Follow-ups) makes them searchable                                                                                                                                                                                                                                                                                             |      |
| 9 (#6)    | Locally: `npx wrangler login` before `npm run dev` (Vectorize and Workers AI are remote only)                                                                                                                                                                                                                                                                                                                                                                                  |      |

## Risks and open questions

- **Links saved before this issue have no vector** and never show in search. Re-saving a `done` link returns it
  unchanged. A one-off re-index (a route or script that embeds every `done` link without a vector) is a follow-up.
- **Eventual consistency:** a vector is searchable a few seconds after `upsert`; a link that just turned `done` may
  be missing from a search for that long, and the 5-minute cache can keep that answer when it has other results (an
  answer without results is not cached). Accepted for one user.
- **Stale cache:** a link saved, re-saved or failed in the 5 minutes after a search with results is not reflected
  until the entry expires. Accepted (the issue asks for 5 minutes).
- **Gateway rate limit 30 a minute** is now shared by summaries, link embeddings and query embeddings. A search that
  gets a 429 answers 503 `search_unavailable`; a cached query does not call the gateway. Issue 10+14 may raise it.
- **KV Free plan: 1,000 writes a day:** one write per uncached search with results; fine for one user. A failed write is logged,
  never an error.
- **Orphan vectors** of failed or re-saved links stay in the index; search drops them (no `done` row) but they use one
  of the 5 slots, so a search can return fewer than 5. A cleanup is a follow-up.
- **No minimum score:** the 5 nearest links come back even when none is close. A threshold can come with issue 16
  (evaluation).
- **Query text is user data:** it is never logged; the KV key is its hash, the cached value holds it (needed for the
  answer's `query`).
- **Daily free neurons used up (3036) now fail new links:** `embed` throws a `NonRetryableError` and the link ends
  `failed` (re-saving it later queues it again), where #5 alone ended `done` with an empty summary. This follows from
  Auto-decision 2 and PRD 7; an embedding is about 2.5 neurons, so the summaries use the budget up first.
- **No query prefix:** bge v1.5 suggests an instruction prefix for short retrieval queries; not used for now. Issue
  16 (evaluation) can measure it.
- **Local dev writes to the production index:** with `remote: true` a locally saved link's vector goes to
  `stash-search` under a local id. Production search drops it (no `done` row with that id in production D1), but it can
  take one of the 5 slots. Accepted, like local summaries going through the production gateway (#5); local use is rare.
- **Gateway rate limit and the load test (issue 18):** k6 runs against a preview, so it uses `stash-staging`, not
  production; it should send a few fixed queries, which KV answers after the first miss.
- **Vectorize in tests:** the binding has no local simulation; every test passes a fake `SEARCH_INDEX` in the env, and
  Workflow tests mock the `index` step, so the real binding is never called with `remoteBindings: false`.

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Embedding model `@cf/baai/bge-base-en-v1.5` (768, cosine, `cls` pooling).** Why: current, typed, simple input,
   about 2.5 neurons per link. Alternative: `@cf/google/embeddinggemma-2` (much cheaper, but untyped here and
   Free-plan availability unconfirmed); the docs-researcher recommended it, the plan does not take it for those two
   reasons.
2. **A failed embed or index fails the link.** Why: PRD 7 (`done` includes the search index); retries cover
   temporary errors. Alternative: end `done` without a vector.
3. **Embedding text falls back to the excerpt when the summary is empty.** Why: the link stays findable.
   Alternative: title only.
4. **Previews bind `AI`, `SEARCH_INDEX`, `CACHE` (staging resources) and `AI_GATEWAY: stash-staging`,** so search can
   be tried on a pull request preview. Changes two config tests of #4 and #5. Alternative: no search on previews
   (503).
5. **KV key `search:v1:<sha-256 of the lower-case, whitespace-collapsed query>`, value the whole answer, TTL 300 s,
   header `x-stash-cache: hit | miss`.** Why: short keys, case and spacing do not split the cache, the header makes
   the cache visible in the demo. Alternative: the raw query as key.
6. **Query limits: 1 to 200 characters after trimming, else 400 `bad_query`; an embed or Vectorize failure is 503
   `search_unavailable`, also for a failing D1 read; the echoed `query` is the normalised, lower-case one.** Why: PRD 10
   names `bad_query`; 503 tells the page the service, not the query, failed.
   Alternative: 500.
7. **Search results come from D1 (`done` rows only), in Vectorize's score order.** Alternative: Vectorize metadata.
8. **`remote: true` on the `SEARCH_INDEX` binding (top level and production, so they stay equal).** Why: Vectorize
   has no local simulation; without it every link saved under `npm run dev` ends `failed` at `index`. Cost: local
   vectors land in the production index (Risks). Alternative: no flag, local links fail at `index`, or a separate
   `stash-search-dev` index (a third index, and the top level would differ from production).
9. **Two new resources per environment created by the build through the MCP server; a failed create stops the run
   (`BLOCKED`).** Why: a binding to a missing index or namespace breaks the deploy. Alternative: a `(manual)` slice
   and a merge that fails to deploy until Ahmad creates them.

10. **(build) `indexLink` takes `Vectorize | VectorizeIndex`.** `wrangler types` declares `SEARCH_INDEX` as
    `VectorizeIndex`, whose `upsert` result is the V1 shape (`ids`, `count`); a V2 index is `Vectorize` and answers
    `{ mutationId }`. The log field is `mutationId` when present, else `null`. Alternative: a cast to `Vectorize`.
11. **(build) The `npm run dev` page check of slice 6 was not run.** The runner guard blocks `wrangler dev` while
    `wrangler.jsonc` has a remote binding (`remote: true` on `SEARCH_INDEX`). The page is covered by the static
    checks in `test/search-view.test.ts`; slice 9 (manual) is the local check. Alternative: drop `remote: true` (local
    links would end `failed` at `index`).
12. **(build) Vectorize indexes created without a description.** The runner guard refused the create call with a
    description containing parentheses; a description is optional and only shows in the dashboard.
13. **(build) The tests were written alongside the implementation, not strictly before it.** The test-writer ran in
    the background while the slices were implemented from the plan, so the committed tests (`test: failing tests for
#6`) were not all seen failing first. Seen failing against the code: `cacheKey` normalising its input (fixed in
    `src/search.ts`) and the two old preview config cases (rewritten). Alternative: wait idle for the test-writer.
14. **(build) `cacheKey` normalises its input itself** (`normaliseQuery`), so `Pricing` and `pricing` share a key
    even when called directly; the search error messages live in `readSearch` in `public/search-view.js`, not in
    `readReply`, so other replies keep `Error: <code>`.
15. **(ship) From the review's recommendations: `embedding_dimensions` is a `NonRetryableError`** (a retry gives the
    same length) **and the search input has `aria-label="Search"`.** Not taken: a timeout on the search request
    (Follow-ups). Alternative: leave both as built.
16. **(ship) No per-IP rate limit on `GET /api/search` in this change.** The security-guidance hook flagged it at
    commit (sibling of `SAVE_LIMITER`). PRD 8 defines `SAVE_LIMITER` for saves only, PRD 10 gives search no 429, and
    PRD 6.10 load-tests the search path at scale; a 429 on search changes that contract. Cost stays capped by the
    AI Gateway rate limit (PRD's spend cap) and by KV for repeated queries. Alternative: `SAVE_LIMITER` keyed
    `search:<ip>` on a cache miss (Follow-ups).
17. **(review) An answer without results is not cached.** The code review found that an empty answer kept a link
    indexed a minute later out of that query's results for up to 5 minutes. Cost: a query that keeps finding nothing
    embeds on every search and counts against the shared 30-a-minute gateway limit (low risk for one user; the search
    rate limit follow-up covers it). Alternative: an index generation counter in the key, bumped in `indexLink` (one
    more KV write per link).

## Follow-ups

For the pull request's `## Follow-ups`:

- Re-index links that were `done` before this issue (no vector).
- Remove a link's vector when it fails after `index` or is re-saved under a new id (orphans).
- A timeout (about 10 s) on the embed call and the Vectorize query in `searchLinks`, ending in 503 `search_unavailable`.
- A rate limit for `GET /api/search` (a limiter binding or the WAF rule of issue 17), so uncached searches cannot use
  up the gateway's 30-a-minute limit (which would fail new links at `embed`) or KV's 1,000 free writes a day.
- `summarise` in `src/summary.ts` throws `no_ai_gateway` as a retryable `Error`; it is a configuration error and
  should be a `NonRetryableError` (`embed` copies the pattern).

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES

Must fix:

1. No workable test that the Workflow embeds title + summary: Workflow instances use the pool's env, so a fake `AI`
   cannot be passed in. Done: the Workflow builds the input only through `embeddingText`, whose unit tests are the
   proof; the Workflow test checks `embed`, `index` and `mark done` results and the stored summary.
2. No failure path for a D1 error in search. Done: anything `searchLinks` throws (embed, Vectorize, D1) answers 503
   `search_unavailable` and logs `search_failed`; a test uses a throwing `DB` fake.

Suggestions (all taken): the `waitUntil` test calls `handler.fetch` with a fake ctx; the query is lower-cased for the
embedding, the key and the echo; Risk for 3036 failing new links; a test that the query text is never logged; Risk
for the missing bge query prefix; the index is named `stash-search` (the queue is `stash-links`), `PROD_VALUES` gains
`stash-search`, `stash-cache` and the production KV id.

### Plan re-review (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

Must fix: none. Both earlier must-fix items are resolved and every suggestion is in the plan. Suggestions taken
afterwards (wording only): Auto-decision 6 names the D1 read and the lower-case echo; slice 2 says the config test
changes if `remote: true` is dropped; the Docs brief line on `remote: true` with `remoteBindings: false` is updated.
