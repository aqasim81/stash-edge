Ship stage for GitHub issue #$ARGUMENTS (steps 5, 6 and 7 of the flow in CLAUDE.md).

1. Switch to the issue's branch. Read the plan file `docs/plans/$ARGUMENTS-*.md` and the diff against `main`.
   If any slice is unticked or tests fail, stop and tell me.
2. **Simplify:** run the `simplify` skill. Tests and checks must still pass.
3. **Code review:** stage the changes with `git add -A` (a separate command), then run the `reviewer` subagent on the
   staged diff. Fix every must-fix item, re-stage, and run the reviewer again until it says READY TO COMMIT.
4. Record the review for the commit gate: `node .claude/hooks/mark-reviewed.mjs`.
5. Update PROGRESS.md (decisions log, demo script) and AI_NOTES.md if the review found an AI mistake worth noting;
   stage them, run `node .claude/hooks/mark-reviewed.mjs` again, then commit in a separate command with a clear
   message that ends with `Closes #$ARGUMENTS`.
6. Push the branch (`git push -u origin <branch>`) and open a pull request with `gh pr create` using
   .github/pull_request_template.md. Tick the met acceptance criteria in the pull request description.
7. Tell me the pull request link and stop. I try the preview URL and merge (in `scripts/auto/run_all.sh`, GitHub
   auto-merges once `check` is green).
