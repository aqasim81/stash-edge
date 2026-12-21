# Stash

A personal read-it-later app built entirely on Cloudflare's Developer Platform. Paste a link and Stash saves it at once,
then in the background opens the page in a real browser, stores a screenshot, writes a short AI summary and makes it
searchable by meaning. Open tabs update live, and you can ask questions about everything you have saved.

**Live:** [stash-edge.aqasim81.workers.dev](https://stash-edge.aqasim81.workers.dev) (live after the first CI deploy) · **Spec:** [PRD.md](PRD.md) · **Status and decisions:** [PROGRESS.md](PROGRESS.md)

## Architecture

```mermaid
flowchart LR
    U[Browser] -->|POST /api/links| W[Worker]
    W --> T{Turnstile + Rate Limiting}
    T --> D1[(D1: links)]
    T --> Q[[Queue]]
    Q -.->|after 3 failures| DLQ[[Dead letter queue]]
    Q -->|createBatch| WF[Workflow: ProcessLink]
    WF -->|/screenshot, /markdown| BR[Browser Run]
    BR --> R2[(R2: screenshots + pages)]
    WF --> AI[Workers AI via AI Gateway]
    AI -->|upsert| V[(Vectorize)]
    WF --> D1
    WF -->|RPC notify| AG[StashAgent: Durable Object per owner]
    AG -->|Hibernatable WebSocket: live status + chat| U
    MCP[MCP client e.g. Claude] -->|/mcp, OAuth bearer token| W
    U -->|GET /api/search| W
    W --> KV[(KV cache)] --> V
    W -.->|ctx.waitUntil| AE[(Analytics Engine)]
    CR[Cron Trigger] --> DG[Daily digest email]
```

The request path answers in under a second: validate, write to D1, put a message on the queue, return.
Everything slow happens in a Workflow, where each step calls one service, is safe to repeat and is retried on its own.
The design follows Cloudflare's RAG reference architecture and its Rules of Workflows and Rules of Durable Objects;
see [docs/ARCHITECTURE_NOTES.md](docs/ARCHITECTURE_NOTES.md).

## Cloudflare services

| Service                      | Job in Stash                                           |
| ---------------------------- | ------------------------------------------------------ |
| Workers                      | API and the `fetch`, `queue` and `scheduled` handlers  |
| Static Assets                | serves the page                                        |
| D1                           | links: URL, status, title, summary, error              |
| Turnstile                    | bot check on Save                                      |
| Rate Limiting                | 20 saves a minute per IP                               |
| Queues                       | hands new links to the background; dead letter queue   |
| Workflows                    | processing steps with per-step retries                 |
| Browser Run                  | `/screenshot` and `/markdown` quick actions            |
| R2                           | stores screenshots                                     |
| Workers AI                   | summaries and embeddings                               |
| AI Gateway                   | logs, caching, rate limit, fallback, Guardrails        |
| Vectorize                    | search by meaning                                      |
| KV                           | caches repeated searches                               |
| Agents SDK / Durable Objects | per-owner agent: live updates, chat, remote MCP server |
| Analytics Engine             | per-link processing metrics                            |
| Cron Triggers + Email        | daily digest                                           |
| Workers Previews             | preview URL per pull request (CI/CD on GitHub Actions) |
| WAF + Access                 | edge rules, and only the owner can open the app        |
| Workers Observability        | Logs, Traces and Issues                                |

Status of each one: see [PROGRESS.md](PROGRESS.md).

## Design choices

The short version; the full log is in [PROGRESS.md](PROGRESS.md#decisions-log).

- **Queue in front of the Workflow:** Save stays fast and spikes are absorbed; the Workflow adds per-step retries and saved progress.
- **Workflow id = link id:** queues deliver at least once, so a repeated delivery cannot start a second run.
- **D1 as source of truth, KV only as cache:** links are relational and need SQL; search results are cheap to cache.
- **4xx from a site is not retried:** a 403 or 404 will not fix itself.
- **One Durable Object per owner, not a global one:** Cloudflare's rule is to model objects around the unit of coordination.
- **Built the RAG pipeline instead of using AI Search:** full control over each step for learning; for a customer I would evaluate AI Search first.

## Run it locally

```bash
npm install
cp .dev.vars.example .dev.vars          # Turnstile test secret; add MCP_OWNER_PASSWORD=<any test password> for /mcp
npx wrangler d1 migrations apply my-stash --local
npm run dev
```

| Command             | Purpose                                               |
| ------------------- | ----------------------------------------------------- |
| `npm run dev`       | local dev server                                      |
| `npm test -- --run` | tests                                                 |
| `npm run check`     | types, lint and format                                |
| `npm run eval`      | AI summary evaluation ([report](docs/eval-report.md)) |

**Summary quality:** `npm run eval` sends the sample URLs of `docs/CHECKLIST.md` through the summary step and checks
each summary (not empty, at most three sentences, shares a keyword with the page title); the target is 90% passing all
checks. Latest result: not run yet, see the [evaluation report](docs/eval-report.md).

## Connect an MCP client

Stash is also a remote MCP server (Agents SDK, Streamable HTTP) at
`https://stash-edge.aqasim81.workers.dev/mcp`, so Claude or any other MCP client can use your stash. It has three
tools:

| Tool                  | What it does                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- |
| `search_links(query)` | searches the saved links by meaning (the same cached search as the page)           |
| `get_link(id)`        | reads one saved link: URL, status, title, summary                                  |
| `save_link(url)`      | saves a link; the page shows it go from `queued` to `done` like any other new link |

The endpoint is protected by its own OAuth 2.1 (Cloudflare's Workers OAuth Provider in the same Worker). When a client
connects, a browser opens the Stash sign-in page; sign in with the owner password (the Worker secret
`MCP_OWNER_PASSWORD`) and press Allow. Tokens last an hour and refresh themselves.

**Claude Code:**

```bash
claude mcp add --transport http stash https://stash-edge.aqasim81.workers.dev/mcp
```

Then run `/mcp` in Claude Code, pick `stash`, choose Authenticate and sign in.

**Claude.ai:** Settings → Connectors → Add custom connector, paste the same URL, then Connect and sign in.

**MCP Inspector:** `npx @modelcontextprotocol/inspector`, transport Streamable HTTP, the same URL.

Example prompts: "Search my stash for storage prices", "Save https://developers.cloudflare.com/agents/ to my stash",
"Get the first link from that search". Titles and summaries come from other sites; the tool descriptions tell the
model they are data, not instructions.

## Metrics and `/api/stats`

Every link whose processing ends writes one Analytics Engine data point (binding `METRICS`, dataset `stash_metrics`,
`stash_metrics_staging` for staging and previews). The Workflow writes it in its own `record metrics` step; a link that
fails before any Workflow (the queue send failed, or the last delivery failed) writes it from the request or queue
handler inside `ctx.waitUntil()`. Columns have no names, so the order is fixed:

| Column    | Value                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| `index1`  | `link`                                                                                                               |
| `blob1`   | final status: `done` or `failed`                                                                                     |
| `blob2`   | failure reason code (`http_404`, `blocked_address`, `queue_send_failed`, ...); `''` when done                        |
| `blob3`   | link id                                                                                                              |
| `blob4`   | where it was written: `workflow`, `save` or `queue`                                                                  |
| `double1` | total ms, from the Workflow's start to the end: wall time, including the Browser Run pacing sleeps, so not work time |
| `double2` | read page ms (Browser Run, or the two fallback steps)                                                                |
| `double3` | screenshot ms                                                                                                        |
| `double4` | summary ms (main and fallback model)                                                                                 |
| `double5` | embed ms                                                                                                             |
| `double6` | Vectorize index ms                                                                                                   |
| `double7` | AI latency ms: summary + embed (Workers AI through AI Gateway)                                                       |

A step that did not run counts 0. `GET /api/stats` (10 a minute per IP) reads the last 24 hours with the Analytics
Engine SQL API and answers the counts per status and the median times of `done` links:

```json
{
	"window": "24h",
	"counts": { "done": 12, "failed": 3, "total": 15 },
	"medianMs": { "total": 45000, "readPage": 1500, "screenshot": 2500, "summary": 3000, "embed": 400, "index": 50, "ai": 3400 }
}
```

It needs two Worker secrets: `STATS_ACCOUNT_ID` and `STATS_API_TOKEN` (an API token with only Account Analytics Read).
Without them it answers 503 `stats_not_configured`. Local writes are thrown away, so locally it reads the remote data.

## Deploy

`wrangler.jsonc` has two environments, each with its own D1 database, queue, dead letter queue, Workflow and rate
limiter counters:

| Environment  | Worker               | URL                                                                                        | Data                                               |
| ------------ | -------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `production` | `stash-edge`         | [stash-edge.aqasim81.workers.dev](https://stash-edge.aqasim81.workers.dev)                 | D1 `my-stash`, queue `stash-links`                 |
| `staging`    | `stash-edge-staging` | [stash-edge-staging.aqasim81.workers.dev](https://stash-edge-staging.aqasim81.workers.dev) | D1 `my-stash-staging`, queue `stash-links-staging` |

GitHub Actions deploys every push to `main` after the `check` job passes: the `deploy` job applies the D1 migrations
and runs `wrangler deploy --env production`; next to it, `deploy-staging` does the same with `--env staging`. A deploy
by hand is `npm run deploy`, which also uses `--env production`. The top level of `wrangler.jsonc` is a copy of
production and is only used by local dev and the tests.

## Previews

Every pull request gets its own preview (Workers Previews) named `pr-<n>`, at
`https://pr-<n>-stash-edge-staging.aqasim81.workers.dev`. The `preview` job builds it after `check` passes and
shows the URL in its job summary; when the pull request is closed, `preview-cleanup` deletes it.

A preview runs the pull request's code on the staging data, never on production: D1 `my-stash-staging`, queue
`stash-links-staging` and Workflow `process-link-staging`. Previews do not consume queues, so links saved in a preview
are processed by the deployed staging Worker, which runs `main`'s code.

## Learn more

The [Stash guide](https://aqasim81.github.io/stash-edge/) (source in [docs/guide/](docs/guide/index.html)) has three
pages: the Cloudflare services and their limits, a walkthrough of one link from Save to `done` with self-check
questions, and how the app was built with AI.

## How it was built

Built with Claude Code under a written harness: [CLAUDE.md](CLAUDE.md) sets the rules (one milestone at a time,
current Cloudflare docs through the docs MCP server, tests with every change), hooks block remote changes and run the
quality gate, and a reviewer subagent checks each diff before commit. Where the AI got things wrong and how that was
caught is logged in [AI_NOTES.md](AI_NOTES.md).
