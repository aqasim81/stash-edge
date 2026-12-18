---
name: add-cloudflare-binding
description: Use when adding a new Cloudflare service or binding to Stash (R2, Workers AI, AI Gateway, Vectorize, KV, Durable Objects, Browser Run, Cron, Email). Gives the checklist so every binding is added the same way.
---

# Adding a Cloudflare binding to Stash

1. **Docs first.** Look up the product's current binding format, API and limits with the `cloudflare-docs` MCP server
   (and the product's `/platform/limits/` page). Note anything that needs a paid plan or a remote resource.
2. **Config.** Add the binding to `wrangler.jsonc`, using the binding name from PRD.md section 8 (for example `SCREENSHOTS`, `AI`, `SEARCH_INDEX`, `CACHE`, `STASH_AGENT`).
3. **Types.** Run `npx wrangler types` so `Env` knows the new binding.
4. **Remote resource.** If the service needs one (bucket, index, namespace, gateway), do not create it. Write the exact
   `wrangler ... create` command into PROGRESS.md under "Commands for Ahmad" and tell me.
5. **Rules.** Follow Cloudflare's best-practice page for the product (Rules of Workflows, Rules of Durable Objects,
   Workers Best Practices). In Workflows: one service per step, steps safe to repeat, results under 1 MiB.
6. **Code.** Keep the service behind a small function in its own file in `src/` (for example `src/screenshots.ts`), so the
   Workflow step only calls that function. Workflow steps that call outside services get retries and a timeout.
7. **Tests.** Add tests in `test/` that mock the service, so they run offline. Cover the happy path and one failure.
8. **Decision.** Add one line to the decisions log in PROGRESS.md: why this service, and what the alternative was.
9. **Demo.** Add one step to the demo script in PROGRESS.md that shows the service working.
