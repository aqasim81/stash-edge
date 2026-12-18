Plan stage for GitHub issue #$ARGUMENTS (steps 1 and 2 of the flow in CLAUDE.md). Do not write any code in this session.

1. Read the issue (`gh issue view $ARGUMENTS`), the PRD.md sections it names, PROGRESS.md and docs/ARCHITECTURE_NOTES.md.
   If an issue it depends on is still open, stop and tell me.
2. Create or switch to the branch `feat/$ARGUMENTS-<short-name>` from an up-to-date `main`.
3. Run the `docs-researcher` subagent for every Cloudflare product involved.
4. Write `docs/plans/$ARGUMENTS-<short-name>.md` from `docs/plans/TEMPLATE.md`: goal, docs brief, design, tests table,
   small slices, commands for Ahmad, risks. Status: draft.
5. Run the `plan-reviewer` subagent. Fix every must-fix item it lists and run it again until it says PLAN OK.
6. Show me the plan summary and the review notes. Wait. When I approve, set `Status: approved`, copy the commands for
   Ahmad into PROGRESS.md, and commit only the plan file and PROGRESS.md: `docs: plan for #$ARGUMENTS`.
7. Tell me to start a new session with `/build-issue $ARGUMENTS`, and stop.
