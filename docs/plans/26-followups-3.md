# Plan: [fu3] Follow-ups from #3 (#26)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/26-followups-3
Spec: PRD.md section 6.11 (delivery: previews on staging, never production data); plan `docs/plans/3-delivery.md`
(Risks, Auto-decision 7); pull request #25, section Follow-ups

## Goal

Two small fixes found by the run of #3, each with a test: `preview-cleanup` stays green when the closed pull request
never had a preview (and still fails on any other error), and a drifted staging D1 can be reset by a documented
command list in PROGRESS.md, which `docs/ci/ci.yml` points to.

## Docs brief

From the docs-researcher, 2026-12-21.

**`wrangler preview delete`**

- Flags: `--name` (default: the current git branch), `--skip-confirmation` / `-y`, `--worker-name`, plus the global
  `--env`. `--env staging` is needed, or the top-level Worker is targeted.
  [commands/workers](https://developers.cloudflare.com/workers/wrangler/commands/workers/),
  [compare-workflows](https://developers.cloudflare.com/workers/previews/compare-workflows/)
- **Not documented:** the exit code and error text when the named preview does not exist. The cleanup example does not
  handle it. [examples](https://developers.cloudflare.com/workers/previews/examples/#delete-closed-pull-request-previews)
- **Not documented:** any `wrangler preview list` / `get`; only `wrangler preview` itself has `--json`. So there is no
  documented way to check that a preview exists before deleting it.
- A Worker keeps at most 100 previews (Free) or 500 (Paid); at the limit Cloudflare deletes the least recently deployed
  one, so a cleanup can also find its preview already gone. [previews](https://developers.cloudflare.com/workers/previews/)

**D1: migrations and a schema reset**

- Applied migrations are tracked in the table `d1_migrations` (config key `migrations_table`; not set in
  `wrangler.jsonc`, so the default). [migrations](https://developers.cloudflare.com/d1/reference/migrations/#customize-migration-directory-and-table)
- `migrations apply` creates the tracking table if it is missing, compares the files with what it records and applies
  the rest; so after `links` and `d1_migrations` are dropped, a new apply runs every migration again (inferred from the
  D1 CLI page, which calls `cf` wire-compatible with Wrangler). [cli-commands](https://developers.cloudflare.com/d1/cli-commands/)
- `wrangler d1 execute --remote --command/--file` runs SQL on the remote database; a failing `--file` leaves it as it
  was. Dropping a table drops its indexes. Do not touch the reserved `_cf_KV` table.
  [get-started](https://developers.cloudflare.com/d1/get-started/),
  [import-export](https://developers.cloudflare.com/d1/best-practices/import-export-data/)
- A failing migration is rolled back; the earlier ones stay applied. Locking between two runs that apply migrations at
  the same time is **not documented**; the Previews docs only advise running the migration command for a shared
  database once. [commands/d1](https://developers.cloudflare.com/workers/wrangler/commands/d1/#d1-migrations-apply),
  [previews/resources](https://developers.cloudflare.com/workers/previews/resources/)
- Time Travel (`wrangler d1 time-travel restore`, 7 days Free / 30 days Paid) overwrites the whole database, also later
  migrations from `main`; not fit to undo one closed pull request's migration.
  [time-travel](https://developers.cloudflare.com/d1/reference/time-travel/)

**This repo:** one migration, `migrations/0001_init.sql` (table `links`, index `links_created`; no FTS tables).
`env.staging` and `env.staging.previews` both bind `DB` to `my-stash-staging`
(`ef9e2f5e-9074-4346-af27-de90377d9b42`), so staging and every preview share one database.

## Design

- **Bindings to add to `wrangler.jsonc`:** none. No remote resource, no change to `wrangler.jsonc`.
- **Files to add or change:**
  - `docs/ci/ci.yml` (the proposed workflow; sessions cannot change `.github/`, Ahmad copies it, PROGRESS row of #3):
    - `preview-cleanup`, step "Delete the preview of this pull request": the delete runs inside an `if`, its output
      captured; on success the output is printed; when it fails and the output matches the not-found pattern, the step
      prints the output and a `::notice` ("pr-<n> had no preview; nothing to delete") and succeeds; any other failure
      prints the output and ends with `exit 1`. The `wrangler preview delete` command stays on one line with the same
      flags; no `continue-on-error`, no `|| true`.

      ```yaml
      - name: Delete the preview of this pull request
        # A pull request closed before its preview run was approved or finished has no preview, and a preview can be
        # gone already (Cloudflare drops the oldest at the limit). "Not found" counts as done; other errors fail.
        run: |
          if out=$(npx wrangler preview delete --env staging --name pr-${{ github.event.pull_request.number }} --skip-confirmation 2>&1); then
            echo "$out"
          elif grep -qiE 'preview[^/]*(not found|does not exist)|could not find preview' <<<"$out"; then
            echo "$out"
            echo "::notice title=No preview::pr-${{ github.event.pull_request.number }} had no preview; nothing to delete"
          else
            echo "$out"
            exit 1
          fi
        env: (unchanged: the two Cloudflare secrets)
      ```

      The pattern is plain alternatives of literal words, so it reads the same in `grep -E` and in a JavaScript
      `RegExp` (the test uses that). The step runs under GitHub's default `bash -e`; a command in an `if` condition
      does not stop the script. The grep reads a here-string, not a pipe, so a later `shell: bash` (pipefail) cannot
      turn a match red.

    - Comments: at the `preview` job's staging migration step and in the header (the `deploy-staging` line), a note:
      staging can drift (a closed, unmerged pull request leaves its migration on `my-stash-staging`; `preview` and
      `deploy-staging` can migrate it at the same time, and a run that failed that way is re-run); the fix is the
      "Staging reset" in PROGRESS.md "Commands for Ahmad" (one comment line names both `Staging reset` and
      `PROGRESS.md`). No job, condition or concurrency change.
  - `PROGRESS.md`:
    - "Commands for Ahmad": one row `fu3 (#26)` "**Staging reset** (when staging D1 drifted: ...)" with the commands
      below (copied in the plan stage, step 6).
    - Decisions log: two lines (below). A `fu3 (#26)` note is not needed in a milestone section (13 has none).
  - `test/delivery-ci.test.ts`, new `test/delivery-progress.test.ts` (test-writer).
- **Request flow, Workflow steps:** unchanged; no Worker code changes.
- **Decisions and the alternative considered** (these go to the decisions log):
  - **`preview-cleanup` treats "preview not found" as done (#26):** a pull request closed before its preview existed
    no longer turns the cleanup red; any other error still does. The not-found text is not documented, so the step
    matches a few wordings; an unknown wording stays red (as today). Alternative: `continue-on-error: true`, which
    hides real failures such as a bad token; or a `preview list` check first, which the docs do not offer.
  - **Staging drift is fixed by a documented reset by hand (#26):** drop the tables of `my-stash-staging` (and
    `d1_migrations`), then apply `migrations/` from `main`. Staging data is disposable. Alternative: a disposable D1
    database per pull request (create on open, delete on close), which needs D1 create and delete rights for the CI
    token, a generated config per preview and more CI steps; or Time Travel, which also rolls back `main`'s later
    migrations.

## Commands for Ahmad (staging reset, the row's text)

Run only when no `preview` or `deploy-staging` run is in progress; staging data is lost (disposable).

1. `git switch main && git pull`
2. List the tables: `npx wrangler d1 execute my-stash-staging --remote --env staging --command "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'"`
3. Drop every table step 2 lists (today `links` and `d1_migrations`; once tables have foreign keys, drop child
   tables first): `npx wrangler d1 execute my-stash-staging --remote --env staging --command "DROP TABLE IF EXISTS links; DROP TABLE IF EXISTS d1_migrations"`
4. `npx wrangler d1 migrations apply my-stash-staging --remote --env staging` (it asks for a confirmation; answer yes)
5. Re-run the `preview` job of every open pull request that adds a migration.

Staging only; never the production database or environment.

## Tests (written first)

| Acceptance criterion                        | Test file and case                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cleanup: "not found" is success             | `test/delivery-ci.test.ts`: the `preview-cleanup` step that holds `wrangler preview delete` has a `grep -qiE '<pattern>'` (or `-iqE`); the pattern, read from the step and turned into `new RegExp(pattern, 'i')`, matches `✘ [ERROR] Preview "pr-12" not found`, `The preview pr-12 does not exist` and `Could not find preview pr-12`                          |
| Cleanup: other errors still fail            | same pattern does **not** match `Authentication error [code: 10000]`, `A request to the Cloudflare API failed. Internal Server Error` and `fetch failed`; the step has an `else` branch with `exit 1` after the grep; the step has no `continue-on-error` and the job none either; no line holding `wrangler preview delete` ends in `\|\| true` or `\|\| :`     |
| Cleanup: the delete is checked, not skipped | the `wrangler preview delete` line is inside `if out=$(` ... `); then` (the line matches `/if\s+\w+=\$\(npx wrangler preview delete/`) and ends in `2>&1); then` (matches `/2>&1\)\s*;\s*then\s*$/`); the existing test (one line, `--env staging`, `--name pr-${{ ... }}`, `--skip-confirmation`) still passes; a `::notice` line follows the grep              |
| ci.yml points to the reset                  | `test/delivery-ci.test.ts` on the raw text (comments kept): one comment line holds both `Staging reset` and `PROGRESS.md`                                                                                                                                                                                                                                        |
| Reset documented in PROGRESS.md             | new `test/delivery-progress.test.ts` (imports `../PROGRESS.md?raw`): the `## Commands for Ahmad` section has a line with `Staging reset`; that line holds `migrations apply my-stash-staging --remote --env staging`, `DROP TABLE`, `d1_migrations`, `sqlite_master`, and does not hold `--env production` nor `my-stash ` (production name followed by a space) |
| Check and tests pass                        | `npm run check` and `npm test -- --run`                                                                                                                                                                                                                                                                                                                          |

The PROGRESS row is added in the plan commit (step 6), so its test passes as soon as it is written; the ci.yml tests
fail until slice 2.

## Slices

- [x] 1. The test-writer writes the tests in the table above (changes to `test/delivery-ci.test.ts`, new
      `test/delivery-progress.test.ts`). Only `test/` is committed (`test: failing tests for #26`) while the ci.yml
      tests fail. `npm run check` stays green (no missing modules).
- [x] 2. `docs/ci/ci.yml`: the cleanup step as in Design, and the staging drift comments. `delivery-ci` tests green.
- [x] 3. PROGRESS.md decisions log (two lines). `npm run check` and `npm test -- --run` pass.
- [ ] 4. (manual) Ahmad, after the merge: copy `docs/ci/ci.yml` to `.github/workflows/ci.yml` (the #3 row; if it was
      copied already, copy it again). Open a pull request, close it without approving its `preview` run, approve
      `preview-cleanup`: the job is green with the notice "had no preview". If it is red with another "not found"
      wording, add that wording to the step's pattern and its test.

## Risks and open questions

- The not-found text of `wrangler preview delete` is not documented. If Wrangler words it differently, the cleanup
  stays red as today (fails safe), and slice 4 shows the real text.
- The pattern is anchored to the preview (code review of the pull request): a "Worker ... not found", a missing
  config or environment and an API 404 (`Not Found [code: 10007]`) stay red, because the preview may still exist under
  another Worker name. If Wrangler words "preview not found" without the word "preview", slice 4 shows it.
- The reset is by hand and needs Ahmad's Cloudflare login on his machine (`wrangler` remote commands are his, rule 8).
  It drops staging data, which is disposable (decision of #3).
- Concurrent migrations from `preview` and `deploy-staging` are not prevented, only documented (re-run the failed run,
  reset if staging is left inconsistent). A shared concurrency group would cancel queued previews of other pull
  requests (#3's review).
- The reset row lists `links` by name; a later migration that adds a table must be dropped too. Step 2 lists them, so
  the row stays right without an edit.
- `test/delivery-ci.test.ts` reads `docs/ci/ci.yml` until Ahmad copies the file (the #3 row moves the import).

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

1. **Staging drift: a documented reset by hand, not a disposable D1 per pull request.** The follow-up names this as a
   product decision. Why: its "Done looks like" asks for exactly the documented reset; it can be undone (docs only),
   does not change PRD.md, and staging data is disposable. A D1 per pull request needs create and delete rights for the
   CI token and deletes resources, which is new scope. Alternative: a D1 per pull request (a later issue if previews
   with migrations become common).
2. **Concurrent staging migrations are documented, not prevented.** Why: the issue's done line asks for the reset and a
   note; a shared concurrency group cancels other pull requests' queued previews. Alternative: one
   `staging-migrations` concurrency group for the migration of `preview` and `deploy-staging`.
3. **"Not found" is matched by a few wordings**, since the docs give neither the text nor a list command. Alternative:
   `continue-on-error: true` (hides real errors).
4. **The reset lives as one row in PROGRESS.md "Commands for Ahmad"**, not in README.md: it is a command for Ahmad, and
   README describes the app. Alternative: a README section.
5. **Ship: simplify skipped.** Why: the change touches only docs (`docs/ci/ci.yml`, PROGRESS.md, the plan) and tests,
   and the simplify skill says to skip such changes. The reviewer found nothing must-fix; its suggestion to narrow
   the not-found pattern waits for the real wording from slice 4. Alternative: run simplify on the YAML step.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### plan-reviewer, 2026-12-21

**PLAN NEEDS CHANGES**

Must fix:

1. The PROGRESS test forbids the production env flag on the `Staging reset` line. The plan's text for that row ends
   with "Never with (production env flag) or `my-stash` (production)". Copied as written, that line fails its own test.
   Dropped, the row loses its safety warning. Fix: word the warning without the forbidden strings (for example "staging
   only; never the production database or environment"). Or scope the test to the backticked `npx wrangler ...` spans,
   and say which in the Tests table.

Checked and fine: both acceptance criteria (with the full "Done looks like" from PR #25 Follow-ups) have a design
element, a test and a slice. GitHub's default shell without `shell:` is `bash -e {0}` (no pipefail). `if out=$(...)`
and `elif ... | grep -q` do not trip `-e`, and the `else` branch exits 1. The PR number in `${{ }}` is an integer,
so there is no injection. The tests are textual checks on `?raw` imports (`*?raw` is declared in test/raw.d.ts, and
README already uses it), so there is no child_process. The existing one-line `preview delete` and token-step tests
still hold for the new step. Every reset command targets `my-stash-staging` with the staging env, and none is run by
Claude. The auto-decision on the "product decision" note is acceptable under CLAUDE.md's BLOCKED rule: it is docs
only, can be undone, and is within the done line. Ahmad should still look at it in the pull request.

Suggestions:

- The "ci.yml points to the reset" check is already half true: `PROGRESS.md` appears in ci.yml's header today. Require
  `Staging reset` and `PROGRESS.md` on the same comment line.
- Use `grep -qiE '...' <<<"$out"` instead of `echo "$out" | grep -q`. Then a later `shell: bash` (pipefail) cannot
  turn a match red through SIGPIPE.
- In step 2's SQL, `_` is a LIKE wildcard. Escape it (`ESCAPE '\'`) or use `NOT GLOB '_cf_*'`; the same goes for
  `sqlite_%`.
- Step 3: if a later migration adds foreign keys, drop child tables first or run `PRAGMA defer_foreign_keys = true`
  first. Add a one-line note.
- Step 4 asks for an interactive confirmation; say so, so it is not mistaken for a hang.

Applied: must-fix 1 (the row's warning now reads "Staging only; never the production database or environment") and
all five suggestions (same-line comment check, here-string grep, `GLOB` in step 2, foreign-key note in step 3,
confirmation note in step 4).

### plan-reviewer, 2026-12-21 (second pass)

**PLAN NEEDS CHANGES**

Must fix:

1. The Tests table (row "Cleanup: the delete is checked, not skipped") says the `wrangler preview delete` line "ends
   with `2>&1)`". The Design's line ends with `2>&1); then`. If the test-writer reads "ends with" literally
   (`endsWith` or a `$`-anchored regex), slice 2 cannot go green without changing the Design. Fix: say the line
   contains `2>&1); then` (or matches `/2>&1\)\s*;\s*then\s*$/`).

Checked and fine:

- The earlier must-fix is resolved. The reset text in "Commands for Ahmad (staging reset, the row's text)", joined
  into one table line with "Staging reset", has the staging migrations-apply command (remote flag, staging env),
  `DROP TABLE`, `d1_migrations` and `sqlite_master`. It has no production env flag, and every `my-stash` is followed
  by `-staging`, never by a space. So it passes the planned PROGRESS test. None of the commands contain a `|`, so
  the table row stays intact.
- The shell step works under GitHub's default `bash -e {0}`. A failing command substitution in an `if` condition and
  a grep in an `elif` condition do not stop the script. The here-string is bash (and the default shell is bash). The
  `else` branch exits 1. The PR number is an integer, so there is no injection. The existing tests still pass: one
  `preview delete` line; the `preview` job's `wrangler preview` filter does not see the cleanup's notice line.
- The applied suggestions are correct. GLOB `'sqlite_*'` / `'_cf_*'` is literal-safe; the foreign-key note and the
  confirmation note are in place, and the same-line comment check is in the table.

Suggestions:

- `echo "$out"` reprints Wrangler output as-is. A line starting with `::` would be read as a workflow command. That
  is unlikely and harmless here, so this is optional: `printf '%s\n' "$out"` behaves the same.

Applied: must-fix 1 (the Tests row now says the line ends in `2>&1); then`, with the regex). Not taken: the `printf`
suggestion, because `printf` prints the same text, so a `::` line would still be read as a workflow command; the
output is Wrangler's own and harmless.

### plan-reviewer, 2026-12-21 (third pass)

**PLAN OK**

Must fix: none.

Checked and fine:

- The second-pass must-fix is resolved. The Tests row now says the delete line ends in `2>&1); then` and gives
  `/2>&1\)\s*;\s*then\s*$/`, which matches the Design's line 70. The companion regex
  `/if\s+\w+=\$\(npx wrangler preview delete/` matches `if out=$(npx wrangler preview delete` as designed.
- The existing test (`test/delivery-ci.test.ts`, one `wrangler preview delete` line with `--env staging`,
  `--name pr-${{ ... }}` and `--skip-confirmation`) still holds for the new step. The `preview` job filter that
  skips `preview delete` lines is unaffected.
- Nothing else changed since the second pass. Criteria, slices, the shell semantics under `bash -e`, and the
  staging-only reset commands (none run by Claude) are as checked before.

Suggestions:

- The `Staging reset` row is not in PROGRESS.md yet. Step 6 of the plan stage must add it before the commit, or the
  new `delivery-progress` test is red in slice 1 for the wrong reason.
