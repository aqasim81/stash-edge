# Plan: [fu7] Follow-ups from #7 (#48)

Status: approved (auto: plan-reviewer PLAN OK)
Branch: feat/48-eval-followups
Spec: PRD.md section 6.8 (Summary evaluation); plan `docs/plans/7-summary-eval.md`; pull request #46 (Follow-ups,
Code review). Depends on #7 [16] (closed; the issue's "[16]" is the milestone key of #7).

## Goal

Three follow-ups from the run of #7, each a small change with tests. After this issue: the eval report also checks the
model's own answer before `cleanSummary` cuts it, and says how many answers were cut; `readSamplePage` resolves the host
of every hop with DoH (`assertPublicHost`) before it fetches, so a name that points at a private address is refused on
the developer's machine; and page-derived text in `docs/eval-report.md` (title, summary, reason) renders on GitHub
without live links.

## Docs brief

From the docs-researcher, 2026-12-21.

- **DoH JSON (1.1.1.1), already used by `src/resolve-host.ts`.** `https://cloudflare-dns.com/dns-query` with header
  `accept: application/dns-json` is current; GET only, no authentication; `name` required, `type` defaults to `A`.
  `Status` is the DNS response code (0 NOERROR, 3 NXDOMAIN); `Answer[]` has `name`, `type`, `TTL`, `data`, and may
  hold CNAME records, so the existing code filters on type 1 (A) and 28 (AAAA). An invalid request is HTTP 400.
  [make-api-requests](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/),
  [dns-json](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/)
- The JSON format has no RFC and may change; a 2026-07-28 change to `data` formatting covers CAA, SVCB, HTTPS and
  similar types, not A/AAAA. [changelog](https://developers.cloudflare.com/1.1.1.1/changelog/)
- Not in the docs: a rate limit, or any difference between calling it from Node and from a Worker. The eval makes at
  most 2 DoH calls per hop, 12 samples, one at a time.
- **GFM autolinks** ([spec, Autolinks (extension)](https://github.github.com/gfm/#autolinks-extension-)): `www.`
  followed by a valid domain, and `http://`, `https://` followed by a valid domain become links; email (`local@domain`,
  local part alphanumerics and `.+-_`) and `mailto:`/`xmpp:` links are found "within any text node"; entity references
  are decoded before. The spec does not say whether an escape stops an autolink.
- **cmark-gfm `extensions/autolink.c`** (what GitHub renders with,
  [source](https://github.com/github/cmark-gfm/blob/master/extensions/autolink.c)): inline triggers on `:` (rewinds
  over letters, accepts `http://`, `https://`, `ftp://`) and `w` (literal `www.`); emails are found in a postprocess
  that merges text nodes and searches for `@`. So a backslash (`https\://`) or an entity (`&#58;`) stops `:` and `www.`
  but not `@`; a zero-width space U+200B inside each trigger (`:\u200B//`, `www\u200B.`, around `@`) stops all of them.
  Not tested against GitHub's renderer from this session (the runner blocks `gh api markdown`): a manual slice checks it.
- github.com also turns `@name` into a user mention (outside the spec), which notifies that user.

No new Cloudflare product, binding or resource in this issue.

## Design

- Bindings to add to `wrangler.jsonc`: none.
- Files to change: `src/eval.ts`, `src/summary.ts`, `src/fetch-page.ts`, `eval/summary.eval.ts`; tests in
  `test/eval.test.ts`, `test/fetch-page.test.ts`, `test/summary.test.ts` (test-writer). PRD.md unchanged.

### Follow-up 3: no live links in page-derived cells (`src/eval.ts`)

- New `noAutolink(text)`: inserts U+200B (zero-width space) so no GFM autolink trigger is left:
  `://` → `:\u200B//` (covers `http`, `https`, `ftp` and any other scheme), `www.` → `www\u200B.` (case-insensitive),
  and `@` → `\u200B@\u200B` (breaks email, `mailto:`/`xmpp:` email links and `@name` mentions).
- New `escapePageText(text)` = `noAutolink(escapeCell(text.replaceAll('&', '&amp;')))`: `&` becomes `&amp;` first, so
  an entity in page text (`a&#64;evil.example`, `&commat;name`, `https&#58;//`, `www&#46;`) shows as typed and never
  decodes to a trigger character. Used for the title, keyword/note, summary (and the `(no summary: <error>)` text)
  cells, and for the title and reason of each unreadable page. The URL column and the
  unreadable page's URL keep `escapeCell` only: the sample URLs come from the repo's own `docs/CHECKLIST.md` and link
  by design (#7 Auto-decision, PR #46). The gateway id keeps `escapeCell` (from `eval/wrangler.jsonc`).
- `escapeCell` itself does not change, so its existing tests stay.

### Follow-up 2: every hop's host resolved before the fetch (`src/fetch-page.ts`, `src/eval.ts`)

- `fetchPage(url, checkHost?)`: new optional second parameter `checkHost: (hostname: string) => Promise<void>`. On
  every hop, after `assertFetchable(current)` and before `fetch`, it awaits `checkHost(current.hostname)` when given.
  Without it nothing changes, so the Workflow path (`src/page-fallback.ts`, which checks the final address in its own
  step) and all existing `fetchPage` tests behave as today.
- `readSamplePage(ai, url)` calls `fetchPage(url, assertPublicHost)`. A name that resolves to a private address throws
  `blocked_address: <host> resolves to <address>` before the page (or the redirect target) is fetched, and before
  `toMarkdown`. In the eval loop that sample is `unreadable` with that reason, like any other read error.
- The eval runs in Node; `src/resolve-host.ts` imports only `NonRetryableError` from `cloudflare:workflows`, which the
  eval's Vitest config already aliases to `eval/workflows-stub.ts`. Node's global `fetch` reaches DoH.
- Limit (unchanged, documented in the doc comment): time of check only; Node looks the name up again for the fetch
  (DNS rebinding), as in the Workflow.

### Follow-up 1: the model's answer before the cut (`src/summary.ts`, `src/eval.ts`, `eval/summary.eval.ts`)

- `src/summary.ts`:
  - New exported `answerText(raw: string): string` = `plainText(dropReasoning(raw))`, the answer as the app would show
    it before the sentence and length cut; `cleanSummary` uses it (same result as today).
  - New exported `summaryAnswer(ai, model, gatewayId, linkId, page)` → `Promise<{ answer: string | null; summary:
string | null }>`: today's body of `summarise` (same gateway check, call, error mapping and logs); `answer` is
    `responseText(result)`, `summary` is `cleanSummary(answer)`. `summarise(...)` keeps its signature and returns
    `(await summaryAnswer(...)).summary`, so the Workflow does not change.
- `src/eval.ts`:
  - `EvalDeps.summarise` returns `Promise<{ answer: string | null; summary: string | null }>`; the fallback rule is
    unchanged (next model when `summary` is `null` or on an error). The result of the model that answered is kept.
  - `checkSummary(summary, title, answer?)` adds `answerSentences: number` (`sentenceCount(answerText(answer))`, 0 for
    none or blank), `answerMaxThreeSentences: boolean` (`answerSentences >= 1 && answerSentences <= MAX_SENTENCES`, so
    no answer fails, like the summary checks) and `cut: boolean` (`firstSentences(text) !== text` on the answer text:
    true only when the app's three-sentence cut really dropped text; `"A. B. C. D"` is not cut; see Auto-decision 7). `pass` is
    unchanged: not empty, at most three sentences in the summary the app keeps, and a title keyword (Auto-decision 1).
    The report row's label says a sample without an answer counts as a fail.
  - `passRates` adds `answerMaxThreeSentences` (share of evaluated samples with `check.answerMaxThreeSentences`; a
    sample without an answer counts as a fail) and `cut` (how many answers were cut, a count). `all` and
    `meetsTarget` are unchanged.
  - `evalReport`: the pass-rates table gets the row `| Model answer at most three sentences (before the cut; not in
"All checks") | n% |`; below the table a line `Answers cut to three sentences: <cut> of <evaluated>.`; the samples
    table gets an `Answer sentences` column after `Sentences`. The Notes section says that the stored summary is cut
    to three sentences, so "At most three sentences" checks the app's limit and the answer row checks the model; that
    the "answer" is the model's text without `<think>` blocks and Markdown markers (not byte for byte); and that "cut"
    counts only the three-sentence cut, not the 600-character cut.
- `eval/summary.eval.ts`: `summarise: (model, linkId, page) => summaryAnswer(env.AI, model, gateway, linkId, page)`.
- Decisions (go to the decisions log in the ship stage): Auto-decisions 1 to 3.

## Tests (written first)

| Acceptance criterion                                       | Test file and case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Raw answer checked, cut answers reported                | `test/summary.test.ts`: `answerText` drops `<think>` and Markdown markers but keeps all sentences; `cleanSummary(x) === ` today's result for the existing cases; `summaryAnswer` returns the model's raw text as `answer` and the cleaned text as `summary`, with the same gateway option and logs as `summarise`; `summarise` still returns only the summary. `test/eval.test.ts`: `checkSummary` with a five-sentence answer and its three-sentence summary gives `sentences: 3`, `maxThreeSentences: true`, `answerSentences: 5`, `answerMaxThreeSentences: false`, `cut: true`, `pass` from the summary checks only; no answer gives `answerSentences: 0`, `answerMaxThreeSentences: false`, `cut: false`; the answer `"A. B. C. D"` (summary the same) gives `cut: false`; `evaluateSamples` keeps the answer of the model that answered (fallback case too); `passRates` gives `answerMaxThreeSentences` and `cut` over evaluated samples only, a sample where both models failed counting as an answer fail, `all` unchanged; `evalReport` has the answer row, the "Answers cut to three sentences: 2 of 10." line and the `Answer sentences` column. Existing T2/T5 fakes move to the `{ answer, summary }` shape |
| 2. Every hop's host passes `assertPublicHost` before fetch | `test/fetch-page.test.ts`: `fetchPage(url, checkHost)` calls `checkHost` with each hop's hostname before that hop's fetch (start and redirect target), and a throwing `checkHost` stops it with no fetch of that hop; without `checkHost` the fetch calls are as today. `test/eval.test.ts` T3: with DoH mocked (as in `test/resolve-host.test.ts`), a name whose A record is `127.0.0.1` throws `blocked_address: <host> resolves to 127.0.0.1` with no page fetch and no `toMarkdown`; a public first hop that redirects to such a name is refused before the second page fetch; the existing T3 cases get DoH replies with a public address and still pass, their `fetchedUrls` lists now holding the two DoH URLs (A, then AAAA) before each page URL; DoH answering HTTP 500 makes `readSamplePage` throw `dns_unavailable` with no page fetch, and `evaluateSamples` records it as `unreadable`; `evaluateSamples` records the refused sample as `unreadable` with its `blocked_address` reason                                                                                                                                                                                                                     |
| 3. No live links from page-derived text in the eval report | `test/eval.test.ts`: `noAutolink` turns `https://`, `http://`, `ftp://`, `www.`, `WWW.`, `user@evil.example`, `mailto:a@b.example` and `@name` into text with U+200B inside each trigger, and leaves text without triggers unchanged; `evalReport` with a title, summary, error and unreadable reason holding `https://evil.example`, `www.evil.example` and `a@evil.example` has none of `://`, `www.` (case-insensitive) or a bare `@` (one not followed by U+200B) in those cells, while the URL column still holds the sample URL as is; `escapePageText` turns `a&#64;evil.example`, `&#64;name` and `&commat;name` into text holding `&amp;#64;` / `&amp;commat;` and no bare `@`, in a title, summary and reason; the report formatted with Prettier's markdown parser (as `eval/summary.eval.ts` does) keeps every U+200B and `&amp;` (test-writer: in the Workers pool through `prettier/standalone` and `prettier/plugins/markdown` if they load there, else in the closest config test, and say which); the existing escaping cases (pipe, brackets, `<`, newline) still pass                                                                                                                                  |

## Slices

- [x] 1. test-writer: the tests in the table, committed while failing. Lint and format are green; `tsc -p
test/tsconfig.json` may fail on the new names (`noAutolink`, `answerText`, `summaryAnswer`, the new check
      fields) until slices 2 to 4 add them, as with earlier issues' failing tests.
- [x] 2. Follow-up 3: `noAutolink` and `escapePageText` in `src/eval.ts`, used in `sampleRow` and the unreadable list.
      Tests of row 3 green.
- [x] 3. Follow-up 2: `checkHost` in `fetchPage`; `readSamplePage` passes `assertPublicHost`; doc comments of both name
      the limit. Tests of row 2 green; `test/process-link.test.ts` and `test/page-fallback*` unchanged and green.
- [x] 4. Follow-up 1: `answerText` and `summaryAnswer` in `src/summary.ts`; `EvalDeps`, `checkSummary`, `passRates`,
      `evalReport` in `src/eval.ts`; `eval/summary.eval.ts` uses `summaryAnswer`. Tests of row 1 green;
      `npm run check` (includes `tsc -p eval/tsconfig.json`) and `npm test -- --run` green.
- [x] 5. PROGRESS.md: under "16. Summary evaluation" one line per follow-up (fu7, #48); decisions-log lines for
      Auto-decisions 1 to 3 (ship stage, with the rest of the docs).
- [ ] 6. (manual) After the merge, check the escape against GitHub's renderer:
      in the next `docs/eval-report.md` pull request (Commands for Ahmad, 16), open the report on GitHub and check that
      no title, summary or reason cell shows a link or an `@` mention. If one does, open an issue.

## Commands for Ahmad

| Milestone | Command                                                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fu7 (#48) | No remote resource. With the next `npm run eval` run (Commands for Ahmad, 16): in the report's pull request on GitHub, check that no title, summary or reason cell renders a link or an `@` mention; the report now also shows the answer row and "Answers cut to three sentences" |

## Risks and open questions

- U+200B is invisible: a reader who copies a URL out of a summary cell gets a broken URL. That is the point (no live
  links from page text); the URL column is untouched.
- The escape is chosen from the spec and cmark-gfm's source, not tested on GitHub from this session; the manual slice
  checks it on the first real report. A miss shows a link in a reviewed pull request, not on the live site.
- `checkHost` makes 2 DoH calls per hop from the developer's machine; if DoH is down, a sample is `unreadable` with
  `dns_unavailable` (no retry in the eval), not silently fetched.
- Time-of-check limit (DNS rebinding) stays, as in the Workflow; documented in the doc comment.
- The answer row is report-only, so the 90% target does not change. If Ahmad wants it to count, `pass` gains
  `&& !cut` in one place, and the target may then need tuning (Auto-decision 1).

## Auto-decisions

1. **The model's answer is reported, not added to "All checks".** What: the issue's product decision. `pass` and the
   90% target stay on the summary the app keeps (after `cleanSummary`); the report adds "Model answer at most three
   sentences" as its own rate, an `Answer sentences` column and "Answers cut to three sentences: n of m". Why: PRD 6.8
   checks "each result" of "the summary step", which is the cleaned summary the user sees; counting the raw answer
   would fail summaries the app shows correctly and change what the target means. Reporting the cut count still shows
   when the model ignores the three-sentence instruction, which is the issue's concern. Not BLOCKED, although the issue
   says "If one needs a product decision, stop with BLOCKED" and marks criterion 1 "(needs a product decision)": in an
   automated run CLAUDE.md and the runner's rules stop only for a decision that cannot be undone or that changes PRD.md
   or the issue's scope. This one does neither: PRD 6.8 is unchanged, it adds only what the criterion asks for ("check
   the raw model answer as well, and report how many answers were cut"), and it is one line to reverse. **Open question
   for Ahmad (listed in the pull request):** should the model's answer count toward "All checks" and the 90% target?
   Alternative: count the raw answer in `pass`
   (`maxThreeSentences` on the answer), which makes the check meaningful but measures the prompt, not the product.
2. **Zero-width space, not backslashes or a code span, against autolinks.** What: U+200B inside `://`, `www.` and
   around `@` in title, summary and reason cells, after `&` → `&amp;` so no entity decodes to a trigger; the URL column
   keeps its link. Why: by cmark-gfm's source a backslash
   or an entity stops `:` and `www.` but not the email `@` (found after text nodes are merged); U+200B stops all three
   and the `@name` mention; a code span would show every summary in monospace and needs its own backtick escaping.
   Alternative: wrap page text in code spans, or drop the summary column from the report.
3. **`fetchPage` gets an optional `checkHost`, not a second fetch loop.** What: the eval passes `assertPublicHost`;
   the Workflow passes nothing and keeps checking the final address in its own step. Why: one redirect loop with the
   SSRF checks stays the only one (`MAX_REDIRECTS`, `assertFetchable`, 512 KB cap); the Workflow is not slowed by DoH
   calls per hop, which its deployed runtime does not need (error 1016). Alternative: pass `assertPublicHost` in the
   Workflow too (stricter, 2 more outside calls per hop in a retried step), or a separate eval-only fetch loop.

4. **Build: one test expectation corrected.** What: in `test/eval.test.ts` "counts the answer without <think> blocks
   and Markdown markers", the expected `answerSentences: 4, cut: true` became `3, cut: false`. Why: by the plan's
   `answerText` (= `plainText(dropReasoning(raw))`, which joins lines with a space) the heading `## Summary` joins
   the next line ("Summary Cloudflare runs your code."), so the answer has three sentences; the case still shows that
   the four `<think>` sentences are not counted. Alternative: make `plainText` end a heading line as a sentence,
   which would change `cleanSummary`'s output for the app.
5. **Build: slice 5 done in build session 2** (PROGRESS.md section 16 and decisions log; the fu7 row in Commands for
   Ahmad was already there), so every non-manual slice is ticked before the ship stage. The answer
   row sits after "All checks" in the pass-rates table, with the cut line below it. The `EvaluatedResult` does not
   keep the raw answer (only its counts in `check`), so the report never prints it. The Prettier round-trip test runs
   in the Workers pool (`prettier/standalone`) and passes, so Prettier keeps every U+200B and `&amp;`.
6. **Ship: `cut` needs more than three sentences in the answer** (reviewer must-fix). What: `cut = answerSentences >
MAX_SENTENCES && answerSentences > sentences`, with a test of a long three-sentence answer through the real
   `cleanSummary`. Why: the 600-character cut can end the summary mid-sentence and lower its count, which the plan's
   `answerSentences > sentences` counted as a three-sentence cut, against the report's Notes. Alternative: count
   sentences of `firstSentences(answerText(answer))` instead (needs a new export from `src/summary.ts`). Replaced by 7.
7. **Review: `cut` calls the app's own `firstSentences`** (code-review finding). What: `cut =
firstSentences(answerText(answer)) !== answerText(answer)`, with `firstSentences` exported from `src/summary.ts`,
   and a test of three long sentences plus an unpunctuated fragment over 600 characters (`cut: false`). Why: rule 6
   still counted that answer as cut, because `sentenceCount` counts the fragment but `firstSentences` finds only three
   sentence ends and keeps it all; only the 600-character cut shortened it. Alternative: count sentence ends with the
   same regular expression in `src/eval.ts` (a second copy that could drift from the app).

## Review notes

Filled in by the plan-reviewer and by Ahmad.

### Plan review 1 (plan-reviewer, 2026-12-21)

Verdict: PLAN NEEDS CHANGES. Must fix (all fixed in the plan):

1. Entities slip past the escape: `a&#64;evil.example` or `&commat;name` decode to `@` on GitHub. Fixed: `&` → `&amp;`
   first in `escapePageText`, with tests.
2. `answerMaxThreeSentences` undefined without an answer. Fixed: no answer counts as a fail; tests and report label.
3. Auto-decision 1 must name the conflict with the issue's "stop with BLOCKED" and leave the product question open for
   Ahmad. Fixed.

Suggestions taken: `cut = answerSentences > sentences` (later replaced, Auto-decisions 6 and 7); a Prettier round-trip test; slice 1 wording on `tsc`; DoH URLs
in `fetchedUrls`; a `dns_unavailable` case; the unreadable title through `escapePageText`.

### Plan review 2 (plan-reviewer, 2026-12-21)

Verdict: PLAN OK. Must fix: none. Checked: all three criteria have design, tests and a slice; `fetchPage` is called
directly only by `page-fallback.ts` and `eval.ts`, so the optional argument cannot be passed by accident; `res.json<T>()`
already type-checks in the eval build; `mockFetch` can fake DoH by URL; no Cloudflare product or remote command.

Suggestions: say in the report Notes that "cut" counts only the three-sentence cut and that the "answer" is without
`<think>` and Markdown markers (taken, wording); run `tsc -p eval/tsconfig.json` already in slice 3 (build may do so);
case-insensitive `www.` is more than cmark-gfm needs, harmless.
