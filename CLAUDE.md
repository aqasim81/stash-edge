# Stash: how to work in this repo

Read these before doing anything:

- `PRD.md`: what to build. The product spec. Do not change it unless I ask.
- GitHub Issues: what to do next, with acceptance criteria. Issue texts are also kept in `.github/issues/`.
- `docs/plans/`: one plan file per issue. The plan is the hand-over between sessions.
- `PROGRESS.md`: the phased plan, the decisions log, the demo script and commands for Ahmad.
- `AGENTS.md`: Cloudflare's rules for this project (always check current docs, commands, Local Explorer).
- `AI_NOTES.md`: where the AI got something wrong and how it was caught. Add to it when that happens.

## The flow for every issue

One stage per session. Each stage starts in a fresh session and ends by writing its result to files, so no session
needs the conversation of the one before it.

| Session  | Command            | Steps                                                                                         | Ends with                                                       |
| -------- | ------------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1. Plan  | `/plan-issue <n>`  | 1 plan (docs-researcher) → 2 plan review (plan-reviewer, then Ahmad approves)                 | approved plan in `docs/plans/`, committed on the branch         |
| 2. Build | `/build-issue <n>` | 3 tests first (test-writer, committed while failing) → 4 implement slice by slice until green | ticked slices in the plan; implementation left uncommitted      |
| 3. Ship  | `/ship-issue <n>`  | 5 simplify → 6 code review (reviewer) → 7 commit, push, pull request                          | pull request that closes the issue; Ahmad tries preview, merges |

- If a build is large, run `/build-issue <n>` again in a new session; it continues from the first unticked slice.
- `/next-issue` picks the next open issue whose dependencies are closed.
- At session start a hook prints the branch, issue, plan file and the open slices. Trust it over your memory.

## Rules

1. One issue at a time, on its own branch `feat/<n>-<name>`. Do not start another issue or stage by yourself.
2. Before using any Cloudflare product, use the `docs-researcher` subagent (Cloudflare docs MCP server). Do not rely on
   memory for APIs, binding formats or limits.
3. No implementation before the plan file is marked `Status: approved` by Ahmad.
4. Tests come first and are written by the `test-writer` subagent from the acceptance criteria.
5. After changing bindings in `wrangler.jsonc`, run `npx wrangler types`.
6. Code changes (`src/`, `migrations/`, `public/`, `wrangler.jsonc`) are committed only in the ship stage, after simplify
   and review. A hook enforces this. Stage and commit in separate commands; never `git commit -a`.
7. `npm run check` and `npm test -- --run` must pass before every commit.
8. Do not create or change remote Cloudflare resources. Add the command to "Commands for Ahmad" in PROGRESS.md.
   Use `wrangler`, not `cf`; do not use the Cloudflare API MCP server (`mcp.cloudflare.com`). The docs MCP server is fine.
9. Code style as in `src/`: small functions, a short doc comment on each, bound SQL parameters only, page text shown with
   `textContent`, never as HTML. Never commit `.dev.vars` or any secret.
10. Never merge, never push to `main`, never force-push. Ahmad merges after trying the preview URL.

## Commands

| Command                                             | Purpose                  |
| --------------------------------------------------- | ------------------------ |
| `npm run dev`                                       | local dev server         |
| `npm test -- --run`                                 | run tests once           |
| `npm run check`                                     | types, lint, format      |
| `npx wrangler types`                                | regenerate binding types |
| `npx wrangler d1 migrations apply my-stash --local` | apply migrations locally |

## Setup in this repo (already configured)

- **MCP:** `.mcp.json` adds the Cloudflare docs server (`cloudflare-docs`).
- **Plugins** (enabled in `.claude/settings.json`): Cloudflare (`cloudflare@cloudflare`); from Anthropic's official
  marketplace: `code-simplifier`, `commit-commands` and `security-guidance`.
- **Subagents:** `docs-researcher` (current docs and limits), `plan-reviewer` (checks the plan before Ahmad approves it),
  `test-writer` (tests from acceptance criteria, edits only `test/`), `reviewer` (code review before commit).
- **Project skills:** `simplify` (step 5), `add-cloudflare-binding` (checklist per new service), `explain-decision`.
- **Commands:** `/plan-issue`, `/build-issue`, `/ship-issue`, `/next-issue`.
- **Hooks:**
  - session start: prints branch, issue, plan file and open slices;
  - before Bash: blocks deploy, secrets, `--remote`, remote create/delete, pushing to `main`, force-push, merging,
    `.dev.vars` and `rm -rf`; and the commit gate (code is committed only after simplify and review);
  - after Edit/Write: runs Prettier on the changed file;
  - on Stop: if code changed, runs `npm run check` and the tests, and sends Claude back to fix any failure.
- **Permissions:** `.dev.vars` cannot be read or edited; check, test, types, local migrations and read-only `gh` run without asking.

## Working in parallel with git worktrees

At most two sessions at a time.

- **Main worktree** (this folder): the main chain in order: 6b, 6c, 13, 7, 8, 9, 10+14, 14b, 12.
- **Side worktree:** only issues that do not depend on the main chain's open work:
  15 (after 6c), 16 (after 8), the k6 scripts for 18 and `docs/waf-rules.md` for 17.

```bash
git worktree add ../stash-edge-side -b feat/<issue>-<name> main
cd ../stash-edge-side && npm install && claude
```

- Run the dev server on another port: `npx wrangler dev --port 8788`. Local D1, KV and R2 data live in each worktree's `.wrangler/`.
- Rebase on `main` after every merge: `git fetch && git rebase origin/main`.
- Do not edit the decisions log or demo script in PROGRESS.md there; put proposed lines in the pull request description.
- Expect conflicts in `wrangler.jsonc`, `src/index.ts` and `worker-configuration.d.ts`; after resolving, run `npx wrangler types`.
- Remove the worktree when the pull request is merged: `git worktree remove ../stash-edge-side`.
