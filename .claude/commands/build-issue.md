Build stage for GitHub issue #$ARGUMENTS (steps 3 and 4 of the flow in CLAUDE.md).

1. Switch to the issue's branch. Read only the plan file `docs/plans/$ARGUMENTS-*.md`, the PRD sections it names and the
   files it lists. If the plan is not `Status: approved`, stop and tell me.
2. If the plan's tests are not written yet: run the `test-writer` subagent with the issue and the plan's tests table.
   Check that the new tests fail for the right reason, then commit only `test/`: `test: failing tests for #$ARGUMENTS`.
3. Implement the first unticked slice. Make its tests pass; `npm run check` and `npm test -- --run` must pass.
   Tick the slice in the plan file. Do not commit code; it is committed in the ship stage.
4. Continue with the next slice. If the context is getting long, stop after a finished slice and tell me to start a new
   session with `/build-issue $ARGUMENTS`.
5. When all slices are ticked and everything is green, add any decisions to the plan, tell me to start a new session
   with `/ship-issue $ARGUMENTS`, and stop.
