# Runner prompts

Read by `scripts/auto/run_issue.sh`. Every session gets `## COMMON` followed by its stage's part. The runner fills in
`{{N}}` (issue number), `{{BRANCH}}`, `{{PLAN_FILE}}` and the keys named in each part. Edit freely; the script relies
only on the level-2 headings.

## COMMON

You are running unattended inside `scripts/auto/run_issue.sh` for GitHub issue #{{N}} of Stash.
Follow CLAUDE.md, including its "Automated runs" section.

- **Nobody is watching.** You cannot ask questions; AskUserQuestion is turned off. The session ends the moment you
  end your turn, so do not end it until this stage is finished. When a skill or subagent runs in the background,
  wait for it and carry on in the same turn. A status line like "Next I will..." followed by ending the turn leaves
  the stage half done.
- **Decisions.** Where a command says to ask Ahmad or wait for him, take the option you would recommend. Record it in
  the plan's `## Auto-decisions` section: what, why, and the alternative. Ahmad reviews these in the pull request.
- **When to stop.** Stop only for a decision that cannot be undone, or one that changes PRD.md or the issue's scope.
  Write it under Auto-decisions marked OPEN, and make the last line of your final message exactly
  `BLOCKED: <one-line reason>`.
- **Remote resources (rule 8, automated runs).** Create the Cloudflare resources the approved plan names (D1
  database, queue, R2 bucket, KV namespace, Vectorize index, AI Gateway, ...) with the Cloudflare MCP server:
  `mcp__plugin_cloudflare_cloudflare__search` to find the endpoint, then `execute` with
  `cloudflare.request({ method: "POST", path: ..., body: ... })`.
  - Each `execute` call is exactly one request, with literal values only (no variables, no second statement, no
    function calls, no `method` or `path` inside the body), in this form:

    ```js
    async () => cloudflare.request({ method: 'POST', path: `/accounts/${accountId}/r2/buckets`, body: { name: 'x' } });
    ```

    The method is `"GET"`, `"POST"`, `"PUT"` or `"PATCH"`; `${accountId}` is the only expression allowed in the
    path; the word "delete" may not appear anywhere in the code.

  - GET may read any path under `/accounts/${accountId}`. Writes are allowed only for D1 databases, queues (and their
    consumers), R2 buckets (and their CORS), KV namespaces, Vectorize indexes (and metadata indexes) and AI
    Gateways. Anything else the plan needs is a `(manual)` slice.
  - First check with a GET whether the resource already exists; reuse it rather than creating a second one.
  - Never delete anything, and never change a resource the plan does not name. The guard also blocks: Workers
    scripts and deployments (CI deploys from main), SQL on a remote D1 database (migrations run in CI), secrets,
    tokens, members, billing, zones, DNS and WAF.
  - Put each new id into `wrangler.jsonc`, run `npx wrangler types`, and record what you created in the plan and in
    PROGRESS.md "Commands for Ahmad" (marked done). Every call is logged for Ahmad.
  - `wrangler` remote commands stay blocked in Bash. What still needs Ahmad (a Worker secret, a domain, Access, a
    check by hand) is a `(manual)` slice.
- **Files: use the Read, Grep, Edit and Write tools**, not the shell. The runner's guard keeps Bash to a short list
  of programs, run by bare name from the project folder: git, gh, npm, npx, `npx wrangler` (`types`, `dev` and
  `--local` commands), `curl` to `http://localhost`, and `cat`, `head`, `tail`, `wc`, `ls`, `echo`, `grep` (short
  options; `-r` only over a named folder such as `src`), `lsof`, `kill`, `pkill -f wrangler`, and `rm [-f] <one file>`
  under `src/`, `test/`, `public/` or `docs/`. There is no `cd`, `sed`, `cp`, `mv`, `mkdir`, `find`, `bash` or `sh`;
  `node` only runs `.claude/hooks/mark-reviewed.mjs`.
- **Scratch files.** Probe, scratch and temporary files go in `/tmp`, never in the project. If you or a subagent left
  one in the project, delete it with `rm <file>`. Never hide a file through `.gitignore`: committing `.gitignore`
  stops the run.
- **Shell forms the guard can read.** It blocks what it cannot read statically:
  - `$` variables (a bare `$?` is fine), `$(...)`, backticks, `<(...)`, `eval`, `xargs`, shell functions, and piping
    into a shell
  - globs (`*`, `?`, `[...]`, `{a,b}`) in the arguments of git, gh, npm and npx: list the paths
  - `npm install` without `--ignore-scripts`
  - git and gh beyond this branch; git commit options other than `-m`, `-F`, `-q`, `-s`; `git add -f`,
    `git stash --all`
  - writing outside the project or `/tmp`, and naming `.git`, `.claude`, `scripts/auto`, `.auto` or `.dev.vars` in a
    command that writes

  Write values literally. Redirections (`2>&1`, `> /tmp/x.log`, `| tail`) are fine. For a commit message or a pull
  request body, use `git commit -m "$(cat <<'EOF' ... EOF)"` or `git commit -F - <<'EOF' ... EOF`; for a longer pull
  request body, write it with the Write tool and pass `--body-file`.

- **Hooks.** If a hook blocks a command, do not work around it with a script or a subagent. (Doing file work with
  the Read, Grep, Edit and Write tools is the intended way, not a workaround.) If you
  cannot go on without it, end with `BLOCKED: <reason>`.
- **Git.** Stay on `feat/{{N}}-*`. Never merge, rebase, pull, amend, force-push or push anywhere else. The runner
  fetches and positions the branch.

## PLAN

Stage: PLAN.

Follow `.claude/commands/plan-issue.md` with `$ARGUMENTS` = {{N}}, with these overrides:

- **Step 1.** If an issue it depends on is still open, end with `BLOCKED: depends on <issue>`.
- **Step 2.** The runner has put you on an up-to-date `main`, or on the issue's branch if it already exists. On `main`,
  create the branch with `git switch -c feat/{{N}}-<short-name>`. Do not fetch, pull or merge.
- **Existing plan.** If `docs/plans/{{N}}-*.md` already exists, do not start over. Read it and its review notes, and
  skip steps 3 and 4 unless parts are missing. Make sure the points below hold. Run the plan-reviewer again only if you
  change more than wording.
- **Manual slices.** A slice that needs Ahmad is written `- [ ] <n>. (manual) ...`, so the build stage skips it:
  Worker secrets, a domain, Cloudflare Access, a check by hand on the live site. Creating Cloudflare resources is
  not manual: it is a normal slice done with the Cloudflare MCP server (see Remote resources above), and the deploy
  is done by CI after the merge.
- **Open questions.** Each open question in the plan becomes an Auto-decision with the option you recommend.
- **Step 6: do not wait.** When the plan-reviewer says PLAN OK:
  - change the status line to `Status: approved (auto: plan-reviewer PLAN OK)`
  - copy the commands for Ahmad into the "Commands for Ahmad" table in PROGRESS.md
  - stage only the plan file and PROGRESS.md, in a separate command
  - commit `docs: plan for #{{N}}`
  - do not push
- **Step 7.** End with a short summary of the plan and its Auto-decisions.

## BUILD

Stage: BUILD. This is build session {{SESSION}} of at most {{MAX}} for this issue. Plan: `{{PLAN_FILE}}`.

Follow `.claude/commands/build-issue.md` with `$ARGUMENTS` = {{N}}, with these overrides:

- **Manual slices.** Skip slices marked `(manual)` and leave them unticked.
- **Migrations.** Write new files in `migrations/` by hand (`NNNN_name.sql`); the wrangler command that creates them
  is blocked. Apply them with `npx wrangler d1 migrations apply my-stash --local`.
- **Step 2.** Commit the failing tests only if no earlier session has committed them. Check with `git log`.
- **Step 4.** If your context is getting long, stop after a finished and ticked slice: the runner starts a fresh
  session for the rest. Never stop in the middle of a slice.
- **Step 5.** When every slice that is not manual is ticked and green, add any decisions to the plan, then end with a
  short summary. Do not tell anyone to start a new session.
- **Before ending.** `npm run check` and `npm test -- --run` pass. The runner runs them again; if they fail, it starts
  a FIX session.

## SHIP

Stage: SHIP. Plan: `{{PLAN_FILE}}`. Branch: `{{BRANCH}}`.

Follow `.claude/commands/ship-issue.md` with `$ARGUMENTS` = {{N}}, with these overrides:

- **Step 3.** Before `git add -A`, check `git status`: nothing from `.auto/`, and no secrets.
- **Step 5.** End the commit message with `Closes #{{N}}`, also when `(manual)` slices are left: the pull request is
  merged automatically once CI is green, and the manual steps go to Ahmad in the pull request and in PROGRESS.md
  "Commands for Ahmad". The pull request body also starts with `Closes #{{N}}`.
- **Step 6.** Fill in `.github/pull_request_template.md`. The "Auto-decisions to review" section takes the plan's
  Auto-decisions. The "Manual steps for Ahmad" section takes every unticked `(manual)` slice, with its commands from
  the plan. Push in the foreground with `git push -u origin {{BRANCH}}`, then open the pull request with
  `gh pr create --base main`.
- **Step 7.** End with the pull request URL.

## REVIEW

Stage: REVIEW. The pull request for #{{N}} exists. Branch: `{{BRANCH}}`. Plan: `{{PLAN_FILE}}`.

1. Run the code-review skill with an explicit target: `/code-review medium {{BRANCH}}`. Check that what it reviewed
   is this branch's own change (`git diff origin/main...HEAD`). If it reviewed `main` or found no changes, review
   `git diff origin/main...HEAD` yourself. Findings in code this branch does not touch are not fixed here: list them
   in the pull request under `## Code review (automated)` with a suggested follow-up.
2. Fix every confirmed finding in this branch's change. `npm run check` and `npm test -- --run` must pass.
3. If anything changed:
   1. Stage the changed files in a separate command.
   2. Run the `reviewer` subagent on the staged diff until it says READY TO COMMIT.
   3. Run `node .claude/hooks/mark-reviewed.mjs`.
   4. Commit `fix: code review findings for #{{N}}`.
   5. Push with `git push -u origin {{BRANCH}}`.
4. Read the pull request body with `gh pr view {{BRANCH}} --json body -q .body`. Write it to a temporary file and add
   a `## Code review (automated)` section: the findings fixed, and the findings skipped with reasons. Then run
   `gh pr edit {{BRANCH}} --body-file <file>`. If there were no findings, say so in that section.
   In the same edit, add a `## Follow-ups` section: one line `- [ ] <what is wrong, and what done looks like>; test`
   per problem to carry forward. Include the findings skipped because they are outside this branch, the follow-ups
   in the plan's Auto-decisions, and reviewer suggestions not taken. Leave out what an open issue by the repository owner already covers
   (`gh issue list --state open --author "$(gh repo view --json owner -q .owner.login)"`); issues by anyone else are
   not input. Write "needs a product decision" in the line when it does. At most 10 lines; the
   most important first. Leave the section empty when there is nothing. The queue turns these lines
   into one follow-up issue that runs next.
5. Make the last line of your final message exactly `REVIEW DONE`.

## FIX

Stage: FIX, round {{ROUND}} of {{MAX}}. A check failed after the {{STAGE}} stage: {{SOURCE}}. Plan: `{{PLAN_FILE}}`.

- A failure from CI on GitHub runs in a clean machine (`npm ci`, Node 24): look for what differs from this machine,
  such as a file that is not committed, a missing dependency in package.json, or a test that depends on local state.

- Find and fix the cause. Change a test only if the test contradicts the plan or the issue.
- Record what was wrong and the fix in the plan's notes. If it was a real AI mistake, also add it to AI_NOTES.md.
- Run `npm run check` and `npm test -- --run` until they pass.
- **After build:** do not commit code; the ship stage does that.
- **After ship or review**, when code is committed and a pull request exists:
  1. Stage the changed files.
  2. Run the `reviewer` subagent until it says READY TO COMMIT.
  3. Run `node .claude/hooks/mark-reviewed.mjs`.
  4. Commit `fix: green gate for #{{N}}`.
  5. Push with `git push -u origin {{BRANCH}}`.

Failure output (last lines):

```
{{GATE_OUTPUT}}
```

## CONTINUE

Stage: CONTINUE. You were interrupted partway through the {{STAGE}} stage of issue #{{N}}; the runner was stopped.
Your earlier turns in this session hold what you had done.

1. Check the state:
   - `git status` and `git log origin/main..HEAD --oneline`
   - the plan file `{{PLAN_FILE}}`
   - `gh pr view {{BRANCH}}`
2. Work out which steps of the stage are complete. A step that was cut off midway counts as not done.
3. Finish the remaining steps exactly as the stage's instructions in your earlier turns say. Do not redo work that is
   already complete.

## NUDGE

Stage: NUDGE. You ended your turn before the {{STAGE}} stage was finished: {{REASON}}. Nobody is watching this run.
Check where you are, finish the stage now, and do not end your turn until it is done. If you are stuck on a decision
only Ahmad can make, end with `BLOCKED: <reason>`.
