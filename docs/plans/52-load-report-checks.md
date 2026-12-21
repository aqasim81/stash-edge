# Plan: [fu13] Follow-ups from #13 (#52)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/52-load-report-checks
Spec: PRD.md section 6.10 (Load testing); plan `docs/plans/13-k6-load-testing.md`; pull request #51 (Follow-ups).
Depends on #13 [18] (closed).

## Goal

Two follow-ups from the run of #13, each a small change with a test. After this issue: a `read.js` report row whose
data is missing (0 requests, or no `http_req_failed` / `server_errors` metric) says "fail" instead of "pass"; and a
test keeps the cell count of the `readReport` and `saveReport` rows equal to the column count of their tables in
`docs/load-report.md`.

## Docs brief

No Cloudflare product, binding or resource in this issue, so no docs-researcher run (rule 2 applies to Cloudflare
products only). The one k6 fact the design leans on comes from the repo, not from memory: `load/read.js` adds 0 or 1
to `server_errors` and `limited` on every response (`record`), and names every sub-metric `readReport` reads in a
threshold, so in a real run every metric is present; a missing one means the script or the summary broke.

## Design

- Bindings to add to `wrangler.jsonc`: none.
- Files to change: `load/lib.js` (`readRow` and its doc comment); `test/load.test.ts` (test-writer: the header
  comment's "Missing count/rate = 0" line, the test "missing counts and rates count as 0", new tests). PRD.md
  unchanged. `docs/load-report.md` unchanged (its tables already match: 8 columns for `read.js`, 6 for `save.js`).

### Follow-up 1: no data is a fail (`load/lib.js`, `readRow`)

- Read the metrics without the `?? 0` fallback first: `requests`, `rate`, `serverErrors` may be `undefined`.
- New condition `hasData = requests !== undefined && requests > 0 && rate !== undefined && serverErrors !== undefined`.
  `passed = hasData && endpointOk && rate < MAX_ERROR_RATE && serverErrors === 0`.
- Display stays as today: a missing count shows `0`, a missing rate `0.00%`, missing 5xx `0` (the cells still read
  `?? 0` for display). The row is "fail", so the zeros do not read as a pass. Alternative: show "n/a" for missing
  values like p95; not taken, it changes the row format and the existing tests for no benefit (the result column
  already says fail).
- `limited` stays optional (missing = 0): the issue names only `http_req_failed` and `server_errors`, and a missing
  `limited` with real traffic is no evidence of failure for the other columns. See Auto-decisions.
- `saveReport` is unchanged: a missing `limited` or `first_limited_at` already fails it (`saveRunResult`).

### Follow-up 2: rows match their table headers (`test/load.test.ts`)

- Test-only. A helper `cellCount(line)` = number of cells in a Markdown table line: trim, drop the leading and trailing
  `|`, split on `|`. No cell in these tables contains a `|`.
- A helper `tableHeader(markdown, firstCell)` finds the header line in `docs/load-report.md` whose first cell is
  `Endpoint` (the `read.js` table) or `Accepted` (the `save.js` table).
- Tests: every line of `readReport(healthy summary)` and of `readReport({ metrics: {} })` has the header's cell count;
  the same for `saveReport` (a passing and an empty summary). Also each blank data row in `docs/load-report.md` has
  its header's count, so the doc's own table stays well formed.
- The counts already match (8 and 6), so these tests are green as soon as they are written; no code change is needed.

## Tests (written first)

| Acceptance criterion                                                                                                                                                        | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readRow` counts missing `http_req_failed`/`server_errors` or 0 requests as a pass; done when such a row says "fail" and "missing counts and rates count as 0" expects that | `test/load.test.ts`, describe `readReport`: "missing counts and rates count as 0 and do not throw" now expects `links` to **fail** (still no throw, `search` row still present); new: "links fails with 0 requests" (count 0, p95 250, rate 0, 5xx 0); "links fails without http_req_failed"; "links fails without server_errors"; "search fails with 0 requests"; "links fails without http_reqs" (rest healthy); control: the healthy-summary test still passes |
| Row cell count matches the table header in `docs/load-report.md`                                                                                                            | `test/load.test.ts`, new describe "report rows match docs/load-report.md": `readReport` rows (healthy and empty summary) have the `Endpoint` header's cell count; `saveReport` rows (passing and empty summary) have the `Accepted` header's cell count; the doc's own data rows have their header's count                                                                                                                                                        |

## Slices

- [x] 1. Tests (test-writer): update the header comment and the "missing counts and rates" test, add the
      fail-on-no-data tests (each starts from the healthy summary and removes or zeroes one metric, including one
      with `http_reqs{name:links}` missing) and the cell-count describe. Commit while the new tests fail.
- [x] 2. `load/lib.js` `readRow`: `hasData` as in the design; doc comment says missing data or 0 requests fails and
      `limited` stays optional (missing = 0). Cell-count tests green with it (no code change expected). Checks and
      tests green. Decisions log line for the pull request: "a load report row with no data fails (#52)".

## Commands for Ahmad

None: no remote resources, nothing to run by hand.

## Risks and open questions

- A real k6 summary might leave out a sub-metric that read.js does name in a threshold (k6 version change). Then the
  row now says "fail" where it said "pass": the intended, safer result; the Notes section of the report records the
  k6 version.
- The cell-count test splits on `|`; a future cell text with a `|` would miscount. Today none has one; the test's
  doc comment says so.

## Auto-decisions

- **Missing `limited{name:<n>}` stays 0, not a fail.** Why: the issue names only `http_req_failed`, `server_errors`
  and 0 requests; the 429 share is an extra check on `search` and `read.js` always records it. Alternative: fail on a
  missing `limited` too; easy to add later, but it widens the issue's scope.
- **Missing values still display as `0` / `0.00%`, not "n/a".** Why: the result column says "fail", and the row
  format and existing tests stay. Alternative: "n/a" cells like the p95.
- **Build: an extra control test for a missing `limited`.** The test-writer added "a missing limited metric stays 0"
  (healthy summary without `limited` passes both rows) to pin the first auto-decision. Alternative: leave it untested.
- **Build: decisions log line for the pull request** (PROGRESS.md is not edited in this run): "a load report row with
  no data fails (#52)".
- **No docs-researcher run.** Why: no Cloudflare product is touched (rule 2). Alternative: run it anyway; nothing to
  look up.

## Review notes

### Plan review (plan-reviewer, automated run, 2026-12-21)

Verdict: PLAN OK. Must-fix items: none.

Checked: both acceptance criteria have a design element, tests and a slice; scope matches the issue; no PRD change;
no Cloudflare product or remote command; tests run offline (Vitest on `load/lib.js`, the doc via `?raw`);
`docs/load-report.md` has 8 (`Endpoint`) and 6 (`Accepted`) columns as the plan says.

Suggestions, all taken: a test with `http_reqs{name:links}` missing and the rest healthy; each fail-on-no-data test
starts from the healthy summary and removes one metric; slice 3 folded into slice 2; the `readRow` doc comment says
`limited` stays optional.
