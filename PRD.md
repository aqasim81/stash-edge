# Stash: Product Requirements

## 1. Summary

Stash is a personal read-it-later app on Cloudflare. You paste a link; Stash saves it, opens the page in a
real browser, takes a screenshot, writes a short AI summary and makes the page searchable by meaning. The
page updates live while this happens, and every morning an email lists what you saved the day before.

It is also a learning project: each feature uses a different Cloudflare service, so the finished app touches
15 of them in a small codebase.

## 2. Problem

- Saved links pile up as bare URLs. A week later you cannot remember what a link was or why you saved it.
- Finding a saved page needs the exact words from its title.
- Pages change or disappear, so the saved link alone is not enough.

## 3. Goals and non-goals

**Goals**

- Saving a link takes one click and answers instantly.
- Every saved link gets a title, a three-sentence summary and a screenshot, without any extra work from the user.
- Search finds pages by meaning ("articles about pricing"), not only by exact words.
- The user always sees the current state of each link, without refreshing.
- Failures are visible with a reason, and never lose the saved link.

**Non-goals (version 1)**

- More than one user, accounts or sharing.
- Saving the full page content for offline reading.
- Browser extension or mobile app.
- Getting around sites that block automated visitors.

## 4. User

One person (the owner), using the app in a desktop or phone browser. The deployed app is protected with
Cloudflare Access, so only the owner can open it.

## 5. User stories

| #   | As the owner, I want to...                        | So that...                                       |
| --- | ------------------------------------------------- | ------------------------------------------------ |
| U1  | paste a URL and press Save                        | the link is kept, even if processing comes later |
| U2  | see each link's title, summary and screenshot     | I remember what the page was about               |
| U3  | see a link move from queued to processing to done | I know what is happening without refreshing      |
| U4  | see why a link failed                             | I can decide to retry or ignore it               |
| U5  | search my links in plain words                    | I find pages without remembering their titles    |
| U6  | get a morning email of yesterday's saves          | I review what I saved without opening the app    |
| U7  | be sure nobody else can use or flood my app       | my data and my bill stay mine                    |

## 6. Functional requirements

### 6.1 Saving a link (U1, U7)

- The page has a URL field, a Save button and a Turnstile check.
- The API accepts only `http` and `https` URLs, and removes the `#fragment`.
- The same URL can be saved only once; saving it again returns the existing link.
- At most 20 saves per minute per IP address.
- Save answers within about a second, before any processing starts.

### 6.2 Processing (U2, U4)

Each new link is processed in the background by a Workflow, following Cloudflare's Rules of Workflows:
one outside service per step, every step safe to repeat, and step return values well under 1 MiB
(large output goes to R2 and only its key is returned).

1. **Mark processing** (D1).
2. **Screenshot** with Browser Run's `/screenshot` quick action; save to R2 under `screenshots/<id>.jpg`
   (same key on every retry) and return only the key.
3. **Read the page** as Markdown with Browser Run's `/markdown` quick action (fallback: plain `fetch` plus
   Workers AI `toMarkdown()`); store the full Markdown in R2 under `pages/<id>.md`; return only the title and the
   first part of the text, truncated well under 1 MiB.
4. **Summarise** in at most three sentences with Workers AI, called through AI Gateway.
5. **Embed** the title and summary with a Workers AI embedding model.
6. **Index**: `upsert` (not `insert`) into Vectorize with the link id as vector id, so a retry does not duplicate it.
7. **Mark done** (D1), then notify the owner's agent (6.3).

- Steps that can fail for temporary reasons are retried with increasing delays and have a timeout.
- A 4xx answer from the site (for example 403 or 404) is not retried.
- If a step fails for good, the link is marked failed, the reason is stored, and the agent is notified.
- No side effects outside `step.do()` (the engine may replay code between steps).

### Queue consumer

- The consumer starts Workflows with `createBatch()` for the whole batch. It skips ids that already exist instead
  of throwing, so repeated deliveries are harmless without extra calls.
- After 3 failed deliveries a message moves to a dead letter queue `stash-links-dlq`, where it can be inspected and replayed.

### 6.3 Live updates (U3)

- The page keeps a WebSocket open. When a link changes status, the page updates by itself.
- One Durable Object per owner (`idFromName(<owner>)`), never one global object for all traffic
  (Rules of Durable Objects: model objects around the unit of coordination).
- The object uses SQLite-backed storage and the Hibernatable WebSockets API, so idle tabs cost almost nothing.
- The Workflow notifies it through an RPC method (for example `notify(linkId, status)`), not through `fetch()`.
- From milestone 14 this object is the `StashAgent` (Agents SDK), which gives these properties out of the box.

### 6.4 Search (U5)

- A search box returns up to 5 links, best match first, matched by meaning.
- The same search within 5 minutes is answered from a cache.

### 6.5 Daily digest (U6)

- Every morning at 06:00 UTC, an email lists links that reached done in the last 24 hours, with title, URL and summary.
- No email is sent when there are none.

### 6.6 Ask your stash (Agents SDK)

- A chat panel on the page. The owner asks questions in plain words ("what did I save about pricing?").
- `StashAgent` extends the Agents SDK chat agent class (runs on the owner's Durable Object). It answers with
  retrieval-augmented generation: embed the question, search Vectorize, read the matching links from D1, then answer
  with Workers AI, listing the links it used.
- Model calls go through AI Gateway with **Guardrails** on: prompts are checked for prompt injection and content
  hazards, responses for content hazards.
- The same agent pushes link status changes to open tabs (6.3). Conversation history is kept in the agent's state.

### 6.6b Stash as a remote MCP server (Agents SDK)

- `/mcp` exposes Stash as a remote MCP server with tools `search_links(query)`, `get_link(id)` and `save_link(url)`,
  so Claude or any other MCP client can use the stash.
- Protected the same way as the app (Access in front, or the MCP server's own OAuth as the Agents SDK guide shows).

### 6.7 Metrics (Workers Analytics Engine)

- One data point per processed link: final status, total time, time per step, AI latency and the failure reason.
- Data points from request handlers are written with `ctx.waitUntil()` so they never slow the response.
- `GET /api/stats` returns counts and median times for the last 24 hours (queried with the Analytics Engine SQL API).

### 6.7b AI Gateway policy

- One gateway, `stash`, for every Workers AI call.
- Caching for repeated identical requests; a rate limit on AI calls as a spend cap; a fallback model through routing
  if the main model fails; Guardrails for the chat (6.6); logs on so evaluations and costs are visible.

### 6.8 Summary evaluation

- `npm run eval` runs the sample URLs in `docs/CHECKLIST.md` through the summary step and checks each result:
  not empty, at most three sentences, and shares at least one keyword with the page title.
- Writes `docs/eval-report.md` with a pass rate per check. Target: 90% or more of summaries pass all checks.

### 6.9 Edge protection (WAF)

- The app runs on a custom hostname in a Cloudflare zone (WAF custom rules do not apply to `workers.dev`).
- Rules: managed ruleset on; block methods other than GET and POST on `/api/*`; an edge rate limiting rule on `POST /api/links`
  in front of the Worker's own limiter; challenge or block known bad bots.
- Every rule is written down in `docs/waf-rules.md` with its expression and why it exists.

### 6.10 Load testing

- k6 scripts in `load/`: `read.js` ramps to 50 virtual users for 2 minutes on `GET /api/links` and `GET /api/search`;
  `save.js` shows the limiter answering 429 after 20 saves a minute.
- Run only against my own preview deployment, with Turnstile test keys.
- Results in `docs/load-report.md`. Targets: p95 under 300 ms for `GET /api/links`, no 5xx errors.

### 6.11 Delivery (GitHub Actions)

- The repo is on GitHub. GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci && npm run check && npx vitest run`
  on every pull request and every push to `main`; this `check` job is a required status check of `main`.
- After `check` passes on `main`, the `deploy` job applies the D1 migrations remotely, then runs `wrangler deploy`. Its
  Cloudflare API token lives in the GitHub Environment `production`, which only `main` may use.
- Each pull request gets its own preview URL (Workers Previews), deployed from GitHub Actions with staging resources.
- Two Wrangler environments, `staging` and `production`, each declaring its own bindings and resources
  (bindings are not inherited between environments). Previews and `staging` never touch production data.

## 7. Link status

```
queued ──► processing ──► done
                 │
                 └──────► failed (with the reason in `error`)
```

| Status     | Meaning                                               |
| ---------- | ----------------------------------------------------- |
| queued     | saved in D1 and waiting on the queue                  |
| processing | a Workflow is running its steps                       |
| done       | title, summary, screenshot and search index are ready |
| failed     | a step failed for good; `error` says why              |

## 8. Architecture

```
Browser ──► Worker (fetch) ──► D1 (queued) ──► Queue ──► queue() ──createBatch──► Workflow (ProcessLink)
                                                 └─► DLQ after 3 failures          ├─ Browser Run /screenshot ─► R2 screenshots/<id>.jpg
                                                                                   ├─ Browser Run /markdown ─► R2 pages/<id>.md
                                                                                   ├─ Workers AI via AI Gateway (summary)
                                                                                   ├─ Workers AI (embedding) ─► Vectorize (upsert)
                                                                                   ├─ D1 (done or failed)
                                                                                   └─ RPC ─► StashAgent (Durable Object per owner)
StashAgent ──► Hibernatable WebSocket ──► Browser (live status + chat; RAG over Vectorize + D1, Guardrails via AI Gateway)
MCP client ──► /mcp (Agents SDK) ──► search_links / get_link / save_link
Search ──► KV cache ──► Workers AI (embedding) ──► Vectorize ──► D1
Cron ──► scheduled() ──► D1 ──► Email
All handlers ──► Workers Logs + Traces + Issues (structured JSON logs); Analytics Engine via ctx.waitUntil()
```

This follows Cloudflare's RAG reference architecture: ingestion through a queue into embeddings, Vectorize and D1;
queries by embedding, vector search, D1 lookup and generation.

| #   | Service               | Binding              | Job                                                       |
| --- | --------------------- | -------------------- | --------------------------------------------------------- |
| 1   | Workers               |                      | API and the entry points `fetch`, `queue`, `scheduled`    |
| 2   | Static Assets         |                      | serves `public/`                                          |
| 3   | D1                    | `DB`                 | links: URL, status, title, summary, screenshot key, error |
| 4   | Turnstile             | `TURNSTILE_SECRET`   | bot check on Save                                         |
| 5   | Rate Limiting         | `SAVE_LIMITER`       | 20 saves per minute per IP                                |
| 6   | Queues                | `LINKS_QUEUE`        | hands new links to the background; DLQ for failures       |
| 7   | Workflows             | `PROCESS_LINK`       | runs the processing steps with retries                    |
| 8   | Browser Run           | `BROWSER`            | `/screenshot` and `/markdown` quick actions               |
| 9   | R2                    | `SCREENSHOTS`        | stores screenshots and page Markdown                      |
| 10  | Workers AI            | `AI`                 | summaries and embeddings                                  |
| 11  | AI Gateway            | (option on AI calls) | logs, caching, rate limit, fallback, Guardrails           |
| 12  | Vectorize             | `SEARCH_INDEX`       | stores embeddings, finds similar ones                     |
| 13  | KV                    | `CACHE`              | caches search results                                     |
| 14  | Durable Objects       | `STASH_AGENT`        | one per owner; hibernatable WebSockets of open tabs       |
| 15  | Cron Triggers + Email | `EMAIL`              | daily digest                                              |
| 16  | Agents SDK            | `STASH_AGENT`        | chat agent, live status push, remote MCP server           |
| 17  | Analytics Engine      | `METRICS`            | per-link processing metrics                               |
| 18  | Workers Previews      |                      | preview URL per pull request (CI/CD on GitHub Actions)    |
| 19  | WAF                   |                      | edge rules in front of the Worker                         |
| 20  | Workers Observability |                      | Logs, Traces and Issues                                   |
| +   | Cloudflare Access     |                      | only the owner can open the app                           |

## 9. Data model (D1)

```sql
CREATE TABLE links (
	id             TEXT PRIMARY KEY,   -- crypto.randomUUID(); also the Workflow id and the vector id
	url            TEXT NOT NULL UNIQUE,
	status         TEXT NOT NULL,      -- queued, processing, done, failed
	title          TEXT,
	summary        TEXT,
	screenshot_key TEXT,               -- R2 key, screenshots/<id>.jpg
	error          TEXT,
	created_at     TEXT NOT NULL       -- ISO 8601, UTC
);
CREATE INDEX links_created ON links (created_at DESC);
```

## 10. API

| Method and path          | Request           | Response                                                                                                         |
| ------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| GET /api/links           |                   | 200 `{ links }`, newest 50 first                                                                                 |
| POST /api/links          | `{ url, token }`  | 201 `{ link }` new; 200 `{ link }` already saved; 400 `bad_url`; 403 `bot_check_failed`; 429 `too_many_requests` |
| GET /api/search?q=       |                   | 200 `{ query, results }`, up to 5 with `score`; 400 `bad_query`                                                  |
| GET /api/live            | WebSocket upgrade | 101; then messages `{ linkId, status }`                                                                          |
| GET /api/stats           |                   | 200 counts and median times, last 24 hours                                                                       |
| /mcp                     | MCP over HTTP     | tools `search_links`, `get_link`, `save_link`                                                                    |
| GET /api/screenshots/:id |                   | 200 JPEG; 404 if none                                                                                            |

## 11. Non-functional requirements

- **Speed:** Save answers in under 1 second. A typical link reaches done within 60 seconds.
- **Reliability:** queue messages are delivered at least once, so starting a Workflow twice for the same link must be harmless
  (`createBatch` skips existing ids). Each processing step is retried on its own and is safe to repeat (fixed R2 keys,
  Vectorize `upsert`, D1 updates by id). Messages that keep failing go to the dead letter queue.
- **Observability:** Workers Logs, Traces (sampled) and Issues on. Logs are structured JSON with `console.log`,
  `console.warn` and `console.error`; never log secrets or the whole `env`.
- **Security:** secrets only in `.dev.vars` (local) or Wrangler secrets (deployed), never in git. All SQL uses bound parameters. Text from pages is shown with `textContent`, never as HTML.
- **Privacy:** the app is private behind Access. No data is shared with third parties beyond the Cloudflare services listed.
- **Cost:** AI calls go through AI Gateway so spend is visible. The rate limit caps how fast costs can grow.
- **Code quality:** TypeScript, ESLint with type-checked rules, Prettier, and a doc comment on every function. `npm run check` must pass before every commit.

## 12. Risks and open questions

| Risk or question                                                                          | Plan                                                                                                   |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Sites block automated visitors (seen: 403 from cloudflare.com and lovable.dev)            | mark failed with the reason; later: honest bot identity, or capture the page in the user's own browser |
| Plan limits on Browser Run, Queues and other services                                     | check current limits before deploying; keep the rate limit                                             |
| Email needs a domain on Cloudflare with email sending set up                              | without one, log the digest instead of emailing it                                                     |
| AI summaries can be wrong or empty                                                        | store what the model returns; empty summary is allowed                                                 |
| Vectorize, Workers AI and AI Gateway need the Cloudflare account during local development | log in with `npx wrangler login` before steps 8 and 9                                                  |
| WAF custom rules need a custom hostname in a Cloudflare zone                              | use a subdomain of a domain already on Cloudflare; until then, document the rules and skip the test    |
| Load tests can trip my own rate limits and spend Browser Run and AI quota                 | load test only the read and search paths at scale; save path only to prove the 429                     |

## 13. Milestones

- [x] 1. Project setup: C3 TypeScript project, lint, Prettier and VS Code format-on-save.
- [x] 2. Worker + Static Assets: serve the page from public/, and send only /api/* to the Worker.
- [x] 3. D1: save links in a `links` table and list them, newest first.
- [x] 4. Turnstile + Rate Limiting: a bot check and at most 20 saves a minute per IP on the Save form.
- [x] 5. Queues: Save puts a message on a queue and returns at once; a consumer picks it up in the background.
- [x] 6. Workflows: the consumer starts a ProcessLink Workflow whose steps are saved and retried on their own.
- [ ] 6c. Platform fixes: `createBatch` in the consumer, dead letter queue, Logs + Traces + Issues, structured logs.
- [ ] 7. Browser Run + R2: `/screenshot` and `/markdown` quick actions, granular idempotent steps, R2 keys only in step results.
- [ ] 8. Workers AI + AI Gateway: summarise each page in three sentences; gateway with caching, rate limit and fallback.
- [ ] 9. Vectorize + KV: turn each summary into a vector for search by meaning, and cache repeated searches in KV.
- [ ] 10. Durable Objects: one object per owner with hibernatable WebSockets and RPC notify, so the list updates live.
- [ ] 11. Cron Triggers + Email: every morning, email a digest of the links saved in the last 24 hours.
- [ ] 12. Deploy + Access: real Turnstile keys, create the resources remotely, deploy, and lock the app with Cloudflare Access.
- [ ] 13. Delivery: preview URLs (Workers Previews), staging and production environments, README.
- [ ] 14. Agents SDK: StashAgent chat with RAG and Guardrails, plus live status (builds on 9 and 10).
- [ ] 14b. Remote MCP server at `/mcp` with `search_links`, `get_link`, `save_link`.
- [ ] 15. Analytics Engine: a data point per processed link and `GET /api/stats`.
- [ ] 16. Summary evaluation: `npm run eval` and `docs/eval-report.md`.
- [ ] 17. WAF: custom hostname, rules from 6.9, documented in `docs/waf-rules.md`.
- [ ] 18. Load testing: k6 scripts and `docs/load-report.md`.

## 14. Success criteria

- All 12 milestones done and deployed.
- Saving 10 links from developers.cloudflare.com ends with 10 done links, each with a title, summary and screenshot.
- A search for a topic in plain words returns the matching page first.
- An open tab shows each status change without a refresh.
- The morning email arrives with the previous day's links.
