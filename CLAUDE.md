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
- Or run all three stages unattended: `caffeinate -i scripts/auto/run_issue.sh <n>` (see "Automated runs").
- `/next-issue` picks the next open issue whose dependencies are closed.
- At session start a hook prints the branch, issue, plan file and the open slices. Trust it over your memory.

## Automated runs

`scripts/auto/run_issue.sh <n>` runs one issue from plan to pull request: a fresh `claude -p` session per stage,
with the overrides in `scripts/auto/prompts.md`, a guard (`scripts/auto/guard.mjs`) on top of the project hooks, and a
green gate after each session. When the gate is red, a FIX session gets the output. A run ends with a reviewed pull
request; Ahmad does the manual steps, tries the preview and merges. Commands: `status`, `pause`, `resume`, `stop`;
details in the script's header. Self-test: `scripts/auto/selftest.sh`.

`scripts/auto/run_all.sh` runs every open issue in one go: the next issue whose dependencies are closed, in the order
of the main chain, through `run_issue.sh`; then it turns on GitHub auto-merge for the pull request, waits until GitHub
has merged it (only with `check` green) and closed the issue, updates `main` and goes on. It stops on `BLOCKED`, a
failed check it cannot fix, a pull request that does not merge, or when no issue is ready. Commands: `status`,
`stop`; `DRY_RUN=1` prints the order. Run it as `caffeinate -i scripts/auto/run_all.sh`.

Prerequisite: branch protection on `main` (pull request required, required status check `check` from
`.github/workflows/ci.yml`, no force-push, no deletion, enforced for admins).
The runner refuses to start without it, because the guard is a seat belt, not a sandbox.

In an automated run (and only there):

- **Rule 3 exception:** the plan is approved without waiting when the plan-reviewer says PLAN OK. The status line
  says `Status: approved (auto: plan-reviewer PLAN OK)`.
- **Auto-decisions:** where a command says to ask Ahmad, take the recommended option and record it under
  `## Auto-decisions` in the plan. The pull request lists them for Ahmad to review.
- **CI:** after ship and review the runner waits for the pull request's required check `check`
  (`.github/workflows/ci.yml`); when it is red, a FIX session gets its log. A run is done only when CI is green.
  Sessions cannot change `.github/`.
- **BLOCKED:** a decision that cannot be undone, or that changes PRD.md or the issue's scope, stops the run. The
  session ends its final message with `BLOCKED: <reason>`.
- **Rule 8 exception (Cloudflare MCP):** sessions create and configure the Cloudflare resources the approved plan
  names through the Cloudflare MCP server (`mcp__plugin_cloudflare_cloudflare__*`), record them in the plan and in
  PROGRESS.md, and never delete anything. The guard allows one literal request per call: GET on account paths, and
  POST/PUT/PATCH only on D1 databases, queues, R2 buckets, KV namespaces, Vectorize indexes and AI Gateways; never
  DELETE, never secrets, tokens, members or billing; every call is logged
  to `.auto/logs/cloudflare-calls.log`, and the queue lists the changes in the pull request. Remote `wrangler`
  commands stay blocked; CI deploys after the merge.
- **Rule 10 exception (run_all.sh only):** the queue script, never a session, turns on GitHub auto-merge for the
  issue's pull request; GitHub merges it only when the required check `check` is green. Nobody tries the change
  before it lands on `main`: tests, review and CI are the gates.
- **Follow-ups:** a run fixes what it finds in its own change. Problems in older code it does not touch go in the
  pull request's `## Follow-ups` section; the queue opens one issue `[fu<n>] Follow-ups from #<n>`
  (at most 10 items) and runs it next. A follow-up issue's own follow-ups are not filed again.
- **Manual slices:** work that needs Ahmad (Worker secrets, a domain, Cloudflare Access, checks by hand) is a slice
  written `- [ ] n. (manual) ...`. The build skips it, and the pull request and PROGRESS.md list it with its commands.
  The pull request still closes the issue, so the queue can go on.

## Rules

1. One issue at a time, on its own branch `feat/<n>-<name>`. Do not start another issue or stage by yourself.
2. Before using any Cloudflare product, use the `docs-researcher` subagent (Cloudflare docs MCP server). Do not rely on
   memory for APIs, binding formats or limits.
3. No implementation before the plan file is marked `Status: approved` by Ahmad (in an automated run: by the
   plan-reviewer's PLAN OK, see "Automated runs").
4. Tests come first and are written by the `test-writer` subagent from the acceptance criteria.
5. After changing bindings in `wrangler.jsonc`, run `npx wrangler types`.
6. Code changes (`src/`, `migrations/`, `public/`, `eval/`, `load/`, `wrangler.jsonc`) are committed only in the ship stage, after simplify
   and review. A hook enforces this. Stage and commit in separate commands; never `git commit -a`.
7. `npm run check` and `npm test -- --run` must pass before every commit.
8. Do not create or change remote Cloudflare resources (automated runs: see the Cloudflare MCP exception above).
   Add the command to "Commands for Ahmad" in PROGRESS.md.
   Use `wrangler`, not `cf`; do not use the Cloudflare API MCP server (`mcp.cloudflare.com`, the Cloudflare plugin's server), except in
   automated runs as described above. The docs MCP server is fine.
9. Code style as in `src/`: small functions, a short doc comment on each, bound SQL parameters only, page text shown with
   `textContent`, never as HTML. Never commit `.dev.vars` or any secret.
10. Never merge, never push to `main`, never force-push. Ahmad merges after trying the preview URL (`run_all.sh`:
    see the auto-merge exception above).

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
