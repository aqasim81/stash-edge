# Plan: [<issue key>] <title> (#<issue number>)

Status: draft <!-- draft → reviewed → approved (only Ahmad sets approved; an automated run sets `approved (auto: plan-reviewer PLAN OK)`) -->
Branch: feat/<n>-<name>
Spec: PRD.md section ...

## Goal

One or two sentences: what works after this issue that did not before.

## Docs brief

Key facts from the docs-researcher (binding format, limits, plan needs, best-practice rules), each with a source link.

## Design

- Bindings to add to `wrangler.jsonc`:
- Files to add or change:
- Workflow steps or request flow (one outside service per step, safe to repeat, results under 1 MiB):
- Decisions and the alternative considered (these go to the decisions log):

## Tests (written first)

| Acceptance criterion | Test file and case |
| -------------------- | ------------------ |

## Slices

- [ ] 1. ...
- [ ] 2. ...
- [ ] 3. (manual) Work only Ahmad can do (remote commands, deploy, live URL); the build stage skips it.

## Commands for Ahmad

Remote commands to run before or after this issue (also copied to PROGRESS.md).

## Risks and open questions

## Auto-decisions

Decisions Claude took in an automated run instead of asking (what, why, the alternative). Ahmad reviews them in
the pull request. A decision marked OPEN stopped the run.

## Review notes

Filled in by the plan-reviewer and by Ahmad.
