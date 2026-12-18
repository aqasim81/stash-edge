# Architecture notes: how Stash follows Cloudflare's guidance

Based on Cloudflare's reference architectures and best-practice guides (developers.cloudflare.com, December 2026).

## Patterns we follow

| Cloudflare guidance                          | What Stash does                                                                                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| RAG reference architecture                   | Ingest: queue, consumer, embeddings, Vectorize, documents in D1. Query: embed, search, D1, generate.                                                         |
| Rules of Workflows                           | One service per step; steps safe to repeat; results under 1 MiB (R2 keys only); `createBatch`.                                                               |
| Rules of Durable Objects                     | One object per owner (not global); SQLite storage; hibernatable WebSockets; RPC instead of fetch.                                                            |
| Workers Best Practices                       | Bindings not REST; Queues and Workflows for background work; Static Assets; `waitUntil`; Logs, Traces, Issues; structured logs; Vitest plugin; environments. |
| Queues                                       | Dead letter queue after 3 failed deliveries.                                                                                                                 |
| AI Gateway                                   | Caching, rate limit, fallback, Guardrails, logs and costs.                                                                                                   |
| Fullstack application reference architecture | Security layer in front (WAF, bots via Turnstile, Access), compute on Workers, storage in D1, R2, KV.                                                        |

## Options considered but not built

- **AI Search** is Cloudflare's managed RAG (indexing, hybrid search, built-in MCP endpoint). I built the pipeline myself
  to control each step; for a customer I would weigh AI Search first, because it removes a lot of code to own.
- **AI Security for Apps** (formerly Firewall for AI): WAF detections for prompt injection and PII on endpoints labelled
  `cf-llm`. A fit in front of the chat once the app has its own domain. Plan availability not checked.
- **Browser Run Human in the Loop**: a person can step in when a site blocks the automated browser. An answer to the
  "sites block bots" risk.
- **D1 read replication with the Sessions API**: lower read latency worldwide; not needed for one user, the first
  step if Stash had many users.
- **R2 event notifications**: a different way to trigger processing (upload to R2, event to a queue, consumer).
- **AI Vibe Coding Platform reference architecture**: AI Gateway, Sandboxes for untrusted generated code, Workers for
  Platforms for hosting users' apps. Relevant if Stash grew into a platform where users build and host their own apps.

## Sources

- https://developers.cloudflare.com/reference-architecture/diagrams/ai/ai-rag/
- https://developers.cloudflare.com/reference-architecture/diagrams/serverless/fullstack-application/
- https://developers.cloudflare.com/reference-architecture/diagrams/ai/ai-vibe-coding-platform/
- https://developers.cloudflare.com/reference-architecture/diagrams/storage/event-notifications-for-storage/
- https://developers.cloudflare.com/workflows/build/rules-of-workflows/
- https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
- https://developers.cloudflare.com/workers/best-practices/
- https://developers.cloudflare.com/queues/configuration/dead-letter-queues/
- https://developers.cloudflare.com/changelog/post/2026-04-15-br-rename/
- https://developers.cloudflare.com/browser-run/
- https://developers.cloudflare.com/workers-ai/features/markdown-conversion/
- https://developers.cloudflare.com/ai-gateway/
- https://developers.cloudflare.com/ai-gateway/features/guardrails/
- https://developers.cloudflare.com/ai-search/
- https://developers.cloudflare.com/waf/detections/ai-security-for-apps/
- https://developers.cloudflare.com/d1/best-practices/read-replication/
