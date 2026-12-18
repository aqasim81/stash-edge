---
name: simplify
description: Simplifies the code changed on the current branch without changing behaviour. Use in the ship stage before the code review, or when asked to simplify, clean up or tidy the changes. Skip for changes that touch only docs or tests.
---

# Simplify the changes on this branch

1. Find the changed code: `git diff main --name-only -- src migrations public wrangler.jsonc` plus uncommitted changes.
2. If the `code-simplifier` agent (from the code-simplifier plugin) is available, run it on those files with the rules
   below. Otherwise apply the rules yourself.
3. Rules:
   - Behaviour stays the same. Do not change test assertions; tests must pass before and after.
   - Reuse existing helpers in `src/` (`json`, `badRequest`, the `log()` helper and so on) instead of new copies.
   - Remove duplication, dead code, needless variables and needless `async`/`await`.
   - Flatten nesting with early returns; keep functions small; keep one outside service per Workflow step.
   - Keep the doc comment on every function, and keep names consistent with PRD.md.
   - Do not touch code outside this branch's changes.
4. Run `npm run check` and `npm test -- --run`. If anything fails, undo the change that broke it.
5. Report what you simplified, file by file, in at most 15 lines.
