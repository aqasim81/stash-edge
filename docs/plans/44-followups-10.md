# Plan: [fu10] Follow-ups from #10 (#44)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/44-followups-10
Spec: PRD.md section 6.7 (Metrics) and the route table (`GET /api/stats`); plan `docs/plans/10-analytics-stats.md`
(Auto-decision 6, Review notes); pull request #43. Depends on #10 [15] (closed).

## Goal

Two follow-ups from the run of #10. After this issue: the decision on a stats panel on the page is made, recorded in
the decisions log and pinned by a test (no panel: the page never calls `/api/stats`); and the decisions-log entry on
the `/api/stats` SQL exception names the 503 code `stats_not_configured`, so a search for the code finds it.

## Docs brief

From the docs-researcher, 2026-12-21.

- Analytics Engine read queries: Workers Free includes 10,000 a day, Workers Paid 1 million a month, then $1.00 per
  million; every POST to the SQL API is one read query. Billing has not started yet.
  [pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/)
- The SQL API documents no fixed rate limit; over its limits it answers 429, 507 or 503 and clients should honour
  `Retry-After`. [SQL API limits](https://developers.cloudflare.com/analytics/sql-api/limits/)
- The docs give no delay between `writeDataPoint()` and when a point can be queried, so a panel could not promise live
  numbers. [SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/)

No new Cloudflare product, binding or resource in this issue.

## Design

- Bindings to add to `wrangler.jsonc`: none.
- Files to add or change:
  - `PROGRESS.md`: two decisions-log lines changed or added (below). No other section changes.
  - `test/stats-panel.test.ts` (new, test-writer): the page does not call `/api/stats`.
  - No change to `src/` or `public/`.
- Follow-up 1, stats panel: **no panel** (Auto-decision 1). A decisions-log line in PROGRESS.md: "No stats panel on the
  page (fu10, #44): every page load would be one uncached Analytics Engine read query (10,000 a day on Free) and one
  call with Ahmad's token, against `STATS_LIMITER` 10 a minute per IP, and the numbers are not live; `/api/stats` stays
  an operations endpoint (demo step 4e, `curl`). Alternative: a small panel that loads the stats on a button press."
  The test pins it: `public/index.html` and every `public/*.js` file contain no `/api/stats`.
- Follow-up 2: the existing line "Exception to "bound SQL parameters only" for `/api/stats` (#10)" changes "(else 503)"
  to "(else 503 `stats_not_configured`)". Wording only.
- Decisions: Auto-decision 1.

## Tests (written first)

| Acceptance criterion                                | Test file and case                                                                                                                                                                                                                                                                |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Stats panel or a decision not to have one        | `test/stats-panel.test.ts`: `public/index.html` and each of `app.js`, `bot-check.js`, `chat-view.js`, `link-view.js`, `live.js`, `reply.js`, `search-view.js` (imported with `?raw`, as in `test/live-view.test.ts`) contain no `api/stats`. Passes today; it guards the decision |
| 2. Decisions-log entry names `stats_not_configured` | none (docs), as the issue says                                                                                                                                                                                                                                                    |

The test for criterion 1 passes as soon as it is written (nothing to build); the build stage commits it with the
other tests and checks it stays green.

## Slices

- [x] 1. test-writer: `test/stats-panel.test.ts` as in the table; `npm test -- --run` green.
- [x] 2. PROGRESS.md decisions log: add the "No stats panel on the page (fu10, #44)" line after the `/api/stats` lines
      of #10, and add `stats_not_configured` to the SQL-exception line. `npm run check` green.

## Commands for Ahmad

None. No remote resource, secret or deploy step.

## Risks and open questions

- If Ahmad wants a panel after all, it is a new issue: a button-loaded panel in `public/` that reads `/api/stats` and
  shows the text with `textContent`; the test from slice 1 then changes. Nothing here is hard to undo.
- The test lists the `public/*.js` files by name (no glob in `?raw` imports); a new page script would not be covered
  until added to the list.

## Auto-decisions

1. **No stats panel on the page.** What: the decision the first criterion allows ("or a decision not to have one"),
   recorded in the decisions log and pinned by a test. Why: not in PRD 6.7 or the page spec; each uncached page-load
   call is one of the Free plan's 10,000 daily read queries and one call with Ahmad's token; `STATS_LIMITER` (10 a
   minute per IP) would turn a few reloads into 429s on the page; data freshness is not documented, so the panel could
   not show live numbers; `/api/stats` is public until Access, and a panel would advertise it. Not BLOCKED: the issue
   offers this option, PRD.md is unchanged, and it is easy to reverse. Alternative: a small panel loaded on a button
   press (one query per press), as a later issue if Ahmad wants it for the demo.
2. **Reviewer suggestions not taken in the plan.** What: criterion 2 stays "test: none (docs)" as the issue says, and
   the test lists the page files by name. Why: keeps the plan to the issue's wording; the build may still use the
   glob form if it type-checks in the Workers pool. Alternative: pin both decisions-log lines in
   `test/delivery-progress.test.ts`, as earlier follow-ups did.
3. **Named file list, not `import.meta.glob` (build).** What: `test/stats-panel.test.ts` imports the eight page files
   by name. Why: the test tsconfig has no `vite/client` types, so `import.meta.glob` does not type-check without a new
   declaration. Alternative: add the types and use the glob, so a new page script is covered automatically.

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review (plan-reviewer, 2026-12-21)

Verdict: PLAN OK

Must fix: none.

Checked:

- Criterion 1: design (no panel, decisions-log line), test (`test/stats-panel.test.ts`) and slices 1-2. The file list
  matches `public/` today (index.html plus seven scripts); none contains `api/stats`, and `?raw` imports are already
  used in `test/live-view.test.ts` (typed by `test/raw.d.ts`).
- Criterion 2: PROGRESS.md line 331 says "(else 503)" and the decisions log has no `stats_not_configured` yet (only
  line 138 outside it); slice 2 fixes that.
- Scope: no `src/`, `public/`, `wrangler.jsonc` or remote change; PRD 6.7 and the route table are untouched. No
  Cloudflare rule applies; no remote command; Commands for Ahmad: none is right.
- BLOCKED vs auto-decision: the issue says "needs a product decision" and "stop with BLOCKED" for those. "No panel"
  keeps the status quo of #10 Auto-decision 6 (merged in #43), changes neither PRD.md nor scope, and is undone by a
  new issue, so an auto-decision fits CLAUDE.md. The pull request must list Auto-decision 1 clearly for Ahmad.

Suggestions:

- Pin the new decisions-log lines in `test/delivery-progress.test.ts`, as earlier follow-ups do (#29, #32, #35): an
  item with `#44` and `stats panel`, and the SQL-exception item containing `stats_not_configured`. This gives slice 1
  a real failing test before slice 2 and makes criterion 2 checkable at no cost.
- Instead of listing scripts by name, consider `import.meta.glob('../public/*.{js,html}', { query: '?raw', eager:
true })`, so a new page script is covered (removes the second risk); keep the named list if the glob does not
  type-check or run in the Workers pool.
- Search for `/api/stats` and `api/stats` (both), so a relative `fetch('api/stats')` is caught too (the plan's test
  table already says `api/stats`; keep it that way in the test).
